import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import pg from 'pg';
import { runMigrations } from '../src/db/migrate.ts';
import { MemoryPlannerStore } from '../src/memory_store.ts';
import { PostgresPlannerStore } from '../src/pg_store.ts';
import { createPlannerServer } from '../src/server.ts';
import type {
  AuthResult,
  PlannerStore,
  PrivacyPreferences,
  PurgeResult,
  UserDataExport,
} from '../src/store.ts';
import { RealtimeHub } from '../src/ws.ts';
import { TestWsClient } from './ws_client.ts';

const DATABASE_URL = process.env.DATABASE_URL;

function jsonReq(method: string, body?: unknown, token?: string) {
  const headers: Record<string, string> = {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (token) headers.Authorization = `Bearer ${token}`;
  return { method, headers, body: body === undefined ? undefined : JSON.stringify(body) };
}

async function runPrivacyLifecycleSuite(store: PlannerStore, pool?: pg.Pool): Promise<void> {
  const hub = new RealtimeHub({ heartbeatIntervalMs: 0 });
  const server = createPlannerServer(store, { realtimeHub: hub, rateLimits: false });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');
  const base = `http://127.0.0.1:${addr.port}`;

  try {
    // Register Alice and Bob.
    const alice = (await (
      await fetch(
        `${base}/auth/register`,
        jsonReq('POST', { email: 'alice.priv@ucla.edu', password: 'AlicePrivPassword123!' }),
      )
    ).json()) as AuthResult;
    const bob = (await (
      await fetch(
        `${base}/auth/register`,
        jsonReq('POST', { email: 'bob.priv@ucla.edu', password: 'BobPrivPassword123!' }),
      )
    ).json()) as AuthResult;

    // 1. Default retention preference is 365 days; invalid values return 400.
    const defRes = await fetch(`${base}/privacy/preferences`, jsonReq('GET', undefined, alice.token));
    assert.equal(defRes.status, 200);
    const defPrefs = (await defRes.json()) as PrivacyPreferences;
    assert.equal(defPrefs.sessionRetentionDays, 365);

    const badLow = await fetch(
      `${base}/privacy/preferences`,
      jsonReq('PUT', { sessionRetentionDays: 3 }, alice.token),
    );
    assert.equal(badLow.status, 400);

    const badHigh = await fetch(
      `${base}/privacy/preferences`,
      jsonReq('PUT', { sessionRetentionDays: 5000 }, alice.token),
    );
    assert.equal(badHigh.status, 400);

    const updRes = await fetch(
      `${base}/privacy/preferences`,
      jsonReq('PUT', { sessionRetentionDays: 30 }, alice.token),
    );
    assert.equal(updRes.status, 200);
    const updatedPrefs = (await updRes.json()) as PrivacyPreferences;
    assert.equal(updatedPrefs.sessionRetentionDays, 30);

    // 2. Create one old session (> 30 days ago) and one current/future session.
    const now = Date.now();
    const oldStart = now - 60 * 86_400_000;
    const oldEnd = oldStart + 3_600_000;
    const freshStart = now + 3_600_000;
    const freshEnd = freshStart + 3_600_000;

    assert.equal(
      (
        await fetch(
          `${base}/sessions`,
          jsonReq('POST', { title: 'Old Midterm Prep', start: oldStart, end: oldEnd }, alice.token),
        )
      ).status,
      201,
    );
    assert.equal(
      (
        await fetch(
          `${base}/sessions`,
          jsonReq('POST', { title: 'Upcoming Final Prep', start: freshStart, end: freshEnd }, alice.token),
        )
      ).status,
      201,
    );

    // Create a study group owned by Alice and invite Bob.
    const groupRes = await fetch(
      `${base}/groups`,
      jsonReq('POST', { name: 'Privacy Audit Group' }, alice.token),
    );
    assert.equal(groupRes.status, 201);
    const group = (await groupRes.json()) as { id: string };

    // 3. Data portability export contains Alice's records and zero secret hashes.
    const exportRes = await fetch(
      `${base}/privacy/data-export`,
      jsonReq('GET', undefined, alice.token),
    );
    assert.equal(exportRes.status, 200);
    const exportBodyText = await exportRes.text();
    assert.equal(exportBodyText.includes('passwordHash'), false);
    assert.equal(exportBodyText.includes('password_hash'), false);
    assert.equal(exportBodyText.includes('token_hash'), false);
    const bundle = JSON.parse(exportBodyText) as UserDataExport;
    assert.equal(bundle.user.email, 'alice.priv@ucla.edu');
    assert.equal(bundle.privacyPreferences.sessionRetentionDays, 30);
    assert.equal(bundle.personalSessions.length, 2);
    assert.equal(bundle.groups.length, 1);

    // 4. Purge expired records removes only the 60-day-old session, preserving upcoming session.
    const secondLogin = (await (
      await fetch(
        `${base}/auth/login`,
        jsonReq('POST', { email: 'alice.priv@ucla.edu', password: 'AlicePrivPassword123!' }),
      )
    ).json()) as AuthResult;
    await fetch(`${base}/auth/logout`, jsonReq('POST', undefined, secondLogin.token));

    const purgeRes = await fetch(
      `${base}/privacy/purge-expired`,
      jsonReq('POST', undefined, alice.token),
    );
    assert.equal(purgeRes.status, 200);
    const purgeResult = (await purgeRes.json()) as PurgeResult;
    assert.equal(purgeResult.deletedSessions, 1);
    assert.equal(purgeResult.prunedTokens, 1);

    const remainingSessions = (await (
      await fetch(`${base}/sessions`, jsonReq('GET', undefined, alice.token))
    ).json()) as Array<{ title: string }>;
    assert.equal(remainingSessions.length, 1);
    assert.equal(remainingSessions[0].title, 'Upcoming Final Prep');

    // 5. Open a live WebSocket for Alice, then verify DELETE /account requires valid password
    // and atomically erases account + disconnects WS + invalidates bearer token.
    const { ticket } = (await (
      await fetch(`${base}/ws/ticket`, jsonReq('POST', undefined, alice.token))
    ).json()) as { ticket: string };
    const ws = await TestWsClient.connect(addr.port, `/ws?ticket=${encodeURIComponent(ticket)}`);
    await ws.waitForEvent((e) => e.type === 'connected');
    assert.equal(hub.activeConnectionCount, 1);

    const wrongPw = await fetch(
      `${base}/account`,
      jsonReq('DELETE', { password: 'WrongPassword123!' }, alice.token),
    );
    assert.equal(wrongPw.status, 401);
    assert.equal(hub.activeConnectionCount, 1);

    const erased = await fetch(
      `${base}/account`,
      jsonReq('DELETE', { password: 'AlicePrivPassword123!' }, alice.token),
    );
    assert.equal(erased.status, 204);
    assert.equal(hub.activeConnectionCount, 0);
    ws.close();

    // Old bearer token and login immediately fail with 401; Bob's account remains unaffected.
    const postEraseMe = await fetch(`${base}/auth/me`, jsonReq('GET', undefined, alice.token));
    assert.equal(postEraseMe.status, 401);

    const postEraseLogin = await fetch(
      `${base}/auth/login`,
      jsonReq('POST', { email: 'alice.priv@ucla.edu', password: 'AlicePrivPassword123!' }),
    );
    assert.equal(postEraseLogin.status, 401);

    const bobMe = await fetch(`${base}/auth/me`, jsonReq('GET', undefined, bob.token));
    assert.equal(bobMe.status, 200);

    if (pool) {
      const userRows = await pool.query('SELECT 1 FROM users WHERE id = $1', [alice.user.id]);
      const sessRows = await pool.query('SELECT 1 FROM study_sessions WHERE user_id = $1', [alice.user.id]);
      const prefRows = await pool.query('SELECT 1 FROM privacy_preferences WHERE user_id = $1', [alice.user.id]);
      const grpRows = await pool.query('SELECT 1 FROM study_groups WHERE id = $1', [group.id]);
      assert.equal(userRows.rowCount, 0);
      assert.equal(sessRows.rowCount, 0);
      assert.equal(prefRows.rowCount, 0);
      assert.equal(grpRows.rowCount, 0);
    }
  } finally {
    hub.closeAll();
    server.close();
    await once(server, 'close');
  }
}

test('Privacy retention, JSON data portability, purge, and account erasure (MemoryPlannerStore)', async () => {
  const store = new MemoryPlannerStore();
  await runPrivacyLifecycleSuite(store);
  await store.close();
});

test(
  'Privacy retention, JSON data portability, purge, and account erasure (PostgresPlannerStore)',
  { skip: !DATABASE_URL },
  async () => {
    const pool = new pg.Pool({ connectionString: DATABASE_URL });
    try {
      await runMigrations(pool);
      await pool.query(
        'TRUNCATE privacy_preferences, calendar_export_consents, group_sessions, group_invitations, group_members, study_groups, auth_tokens, study_sessions, users RESTART IDENTITY CASCADE',
      );
      const store = new PostgresPlannerStore(pool);
      await runPrivacyLifecycleSuite(store, pool);
    } finally {
      await pool.end();
    }
  },
);
