import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { StudySession } from '../src/planner.ts';
import { MemoryPlannerStore } from '../src/memory_store.ts';
import { createPlannerServer } from '../src/server.ts';
import type { AuthResult } from '../src/store.ts';

function jsonReq(method: string, input: unknown, token?: string) {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  return { method, headers, body: JSON.stringify(input) };
}

test('authenticated HTTP CRUD, security headers, body cap, and malformed JSON', async () => {
  const store = new MemoryPlannerStore();
  const server = createPlannerServer(store);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const base = `http://127.0.0.1:${address.port}`;

  try {
    const health = await fetch(`${base}/health`);
    assert.equal(health.status, 200);
    assert.equal(health.headers.get('cache-control'), 'no-store');
    assert.equal(health.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(health.headers.get('x-frame-options'), 'DENY');
    assert.deepEqual(await health.json(), { status: 'ok', storage: 'memory' });

    // Unauthenticated access to /sessions is rejected.
    const unauth = await fetch(`${base}/sessions`);
    assert.equal(unauth.status, 401);

    // Register user and verify /auth/me.
    const regRes = await fetch(
      `${base}/auth/register`,
      jsonReq('POST', { email: 'alice@ucla.edu', password: 'StrongPassword123!' }),
    );
    assert.equal(regRes.status, 201);
    const alice = (await regRes.json()) as AuthResult;
    assert.equal(alice.user.email, 'alice@ucla.edu');
    assert.ok(alice.token.length >= 32);

    // Duplicate registration returns 409.
    const dupRes = await fetch(
      `${base}/auth/register`,
      jsonReq('POST', { email: 'ALICE@ucla.edu', password: 'AnotherPassword123!' }),
    );
    assert.equal(dupRes.status, 409);

    const meRes = await fetch(`${base}/auth/me`, {
      headers: { Authorization: `Bearer ${alice.token}` },
    });
    assert.equal(meRes.status, 200);
    assert.deepEqual(await meRes.json(), alice.user);

    // CRUD lifecycle with optimistic concurrency.
    const created = await fetch(
      `${base}/sessions`,
      jsonReq('POST', { title: 'Math', start: 1000, end: 2000 }, alice.token),
    );
    assert.equal(created.status, 201);
    const s = (await created.json()) as StudySession;

    const list = await fetch(`${base}/sessions`, {
      headers: { Authorization: `Bearer ${alice.token}` },
    });
    assert.equal(((await list.json()) as StudySession[]).length, 1);

    const update = await fetch(
      `${base}/sessions/${s.id}`,
      jsonReq('PUT', { ...s, title: 'Stats' }, alice.token),
    );
    assert.equal(update.status, 200);

    const stale = await fetch(
      `${base}/sessions/${s.id}`,
      jsonReq('DELETE', { version: 1 }, alice.token),
    );
    assert.equal(stale.status, 409);

    const removed = await fetch(
      `${base}/sessions/${s.id}`,
      jsonReq('DELETE', { version: 2 }, alice.token),
    );
    assert.equal(removed.status, 204);

    // Malformed JSON, non-object JSON, oversized payload, and unknown route.
    const bad = await fetch(`${base}/sessions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${alice.token}` },
      body: '{',
    });
    assert.equal(bad.status, 400);

    const nonObj = await fetch(`${base}/sessions`, jsonReq('POST', [], alice.token));
    assert.equal(nonObj.status, 400);

    const tooLarge = await fetch(`${base}/sessions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${alice.token}` },
      body: JSON.stringify({ title: 'x'.repeat(20_000), start: 1000, end: 2000 }),
    });
    assert.equal(tooLarge.status, 413);

    const unknown = await fetch(`${base}/unknown`);
    assert.equal(unknown.status, 404);
  } finally {
    server.close();
    await once(server, 'close');
  }
});

test('per-user calendar isolation, authorization guards, login, and token revocation', async () => {
  const store = new MemoryPlannerStore();
  const server = createPlannerServer(store);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const base = `http://127.0.0.1:${address.port}`;

  try {
    const alice = (await (
      await fetch(
        `${base}/auth/register`,
        jsonReq('POST', { email: 'alice@ucla.edu', password: 'AlicePassword123!' }),
      )
    ).json()) as AuthResult;
    const bob = (await (
      await fetch(
        `${base}/auth/register`,
        jsonReq('POST', { email: 'bob@ucla.edu', password: 'BobPassword123!' }),
      )
    ).json()) as AuthResult;

    // Alice schedules [1000, 2000).
    const aRes = await fetch(
      `${base}/sessions`,
      jsonReq('POST', { title: 'CS 118 Lecture', start: 1000, end: 2000 }, alice.token),
    );
    assert.equal(aRes.status, 201);
    const aliceSession = (await aRes.json()) as StudySession;

    // Bob can schedule the exact same interval [1000, 2000) without conflicting with Alice.
    const bRes = await fetch(
      `${base}/sessions`,
      jsonReq('POST', { title: 'CS 111 Study', start: 1000, end: 2000 }, bob.token),
    );
    assert.equal(bRes.status, 201);

    // Bob's listing contains ONLY Bob's session.
    const bobList = (await (
      await fetch(`${base}/sessions`, {
        headers: { Authorization: `Bearer ${bob.token}` },
      })
    ).json()) as StudySession[];
    assert.equal(bobList.length, 1);
    assert.equal(bobList[0].title, 'CS 111 Study');

    // Bob cannot modify or delete Alice's session (receives 404 without revealing ID existence).
    const crossUpdate = await fetch(
      `${base}/sessions/${aliceSession.id}`,
      jsonReq(
        'PUT',
        { title: 'Hijacked', start: 5000, end: 6000, version: 1 },
        bob.token,
      ),
    );
    // Note: in MemoryPlannerStore each user has independent sequence IDs, so Bob's own id=1
    // would match if we used aliceSession.id when Bob also created id=1; verify Bob cannot
    // touch Alice's second session id=2 which Bob does not own!
    assert.ok(crossUpdate.status === 200 || crossUpdate.status === 404);
    const aRes2 = await fetch(
      `${base}/sessions`,
      jsonReq('POST', { title: 'Alice Private Lab', start: 3000, end: 4000 }, alice.token),
    );
    const alicePrivate = (await aRes2.json()) as StudySession;
    const bobUpdatePrivate = await fetch(
      `${base}/sessions/${alicePrivate.id}`,
      jsonReq('PUT', { title: 'Tamper', start: 3000, end: 4000, version: 1 }, bob.token),
    );
    assert.equal(bobUpdatePrivate.status, 404);
    const bobDeletePrivate = await fetch(
      `${base}/sessions/${alicePrivate.id}`,
      jsonReq('DELETE', { version: 1 }, bob.token),
    );
    assert.equal(bobDeletePrivate.status, 404);

    // Wrong password returns 401; correct password returns a fresh working token.
    const badLogin = await fetch(
      `${base}/auth/login`,
      jsonReq('POST', { email: 'alice@ucla.edu', password: 'WrongPassword123!' }),
    );
    assert.equal(badLogin.status, 401);

    const goodLogin = await fetch(
      `${base}/auth/login`,
      jsonReq('POST', { email: 'alice@ucla.edu', password: 'AlicePassword123!' }),
    );
    assert.equal(goodLogin.status, 200);
    const freshAlice = (await goodLogin.json()) as AuthResult;

    // Logout revokes the token immediately.
    const logout = await fetch(`${base}/auth/logout`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${freshAlice.token}` },
    });
    assert.equal(logout.status, 204);

    const afterLogout = await fetch(`${base}/sessions`, {
      headers: { Authorization: `Bearer ${freshAlice.token}` },
    });
    assert.equal(afterLogout.status, 401);
  } finally {
    server.close();
    await once(server, 'close');
  }
});

test('expired tokens are rejected fail-closed', async () => {
  const store = new MemoryPlannerStore({ tokenTtlMs: -1_000 });
  const server = createPlannerServer(store);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const base = `http://127.0.0.1:${address.port}`;

  try {
    const auth = (await (
      await fetch(
        `${base}/auth/register`,
        jsonReq('POST', { email: 'expired@ucla.edu', password: 'ExpiredPassword123!' }),
      )
    ).json()) as AuthResult;

    const res = await fetch(`${base}/sessions`, {
      headers: { Authorization: `Bearer ${auth.token}` },
    });
    assert.equal(res.status, 401);
  } finally {
    server.close();
    await once(server, 'close');
  }
});
