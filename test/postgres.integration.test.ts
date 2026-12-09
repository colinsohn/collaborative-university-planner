import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import pg from 'pg';
import { runMigrations } from '../src/db/migrate.ts';
import { PostgresPlannerStore } from '../src/pg_store.ts';
import type { StudySession } from '../src/planner.ts';
import { createPlannerServer } from '../src/server.ts';
import type { AuthResult } from '../src/store.ts';

const DATABASE_URL = process.env.DATABASE_URL;

function jsonReq(method: string, input: unknown, token?: string) {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  return { method, headers, body: JSON.stringify(input) };
}

test(
  'PostgreSQL migrations, persistence, per-user isolation, and concurrent conflict races',
  { skip: !DATABASE_URL },
  async () => {
    const pool = new pg.Pool({ connectionString: DATABASE_URL });
    try {
      // Idempotent migration execution (second run applies 0 new files).
      await runMigrations(pool);
      const secondRun = await runMigrations(pool);
      assert.deepEqual(secondRun, []);

      // Clean test tables for deterministic assertions.
      await pool.query('TRUNCATE auth_tokens, study_sessions, users RESTART IDENTITY CASCADE');

      const store = new PostgresPlannerStore(pool);
      const server = createPlannerServer(store);
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const address = server.address();
      assert.ok(address && typeof address !== 'string');
      const base = `http://127.0.0.1:${address.port}`;

      try {
        const health = await fetch(`${base}/health`);
        assert.equal(health.status, 200);
        assert.deepEqual(await health.json(), { status: 'ok', storage: 'postgres' });

        // Register two independent users.
        const alice = (await (
          await fetch(
            `${base}/auth/register`,
            jsonReq('POST', { email: 'alice.pg@ucla.edu', password: 'AlicePgPassword123!' }),
          )
        ).json()) as AuthResult;
        const bob = (await (
          await fetch(
            `${base}/auth/register`,
            jsonReq('POST', { email: 'bob.pg@ucla.edu', password: 'BobPgPassword123!' }),
          )
        ).json()) as AuthResult;

        // Verify raw token is NOT stored verbatim in PostgreSQL.
        const rawLookup = await pool.query(
          'SELECT 1 FROM auth_tokens WHERE token_hash = $1',
          [alice.token],
        );
        assert.equal(rawLookup.rowCount, 0, 'raw bearer tokens must never be stored in DB');

        // 1. Concurrent overlapping POST race (12 simultaneous requests for Alice on [10000, 20000)).
        // PostgreSQL EXCLUDE USING gist guarantees strictly 1 succeeds (201) and 11 fail (409).
        const createRace = await Promise.all(
          Array.from({ length: 12 }, (_, i) =>
            fetch(
              `${base}/sessions`,
              jsonReq(
                'POST',
                { title: `Race-${i}`, start: 10_000 + i * 100, end: 20_000 + i * 100 },
                alice.token,
              ),
            ),
          ),
        );
        const created201 = createRace.filter((r) => r.status === 201);
        const conflict409 = createRace.filter((r) => r.status === 409);
        assert.equal(created201.length, 1, 'exactly one overlapping create may succeed');
        assert.equal(conflict409.length, 11, 'all other overlapping creates must return 409');
        const winner = (await created201[0].json()) as StudySession;

        // Touching endpoint [winner.end, winner.end + 5000) succeeds cleanly.
        const touching = await fetch(
          `${base}/sessions`,
          jsonReq(
            'POST',
            { title: "SQLi'; DROP TABLE users; --", start: winner.end, end: winner.end + 5000 },
            alice.token,
          ),
        );
        assert.equal(touching.status, 201);
        const touchingSession = (await touching.json()) as StudySession;
        assert.equal(touchingSession.title, "SQLi'; DROP TABLE users; --");

        // Bob can independently book the exact same interval [winner.start, winner.end).
        const bobSameSlot = await fetch(
          `${base}/sessions`,
          jsonReq(
            'POST',
            { title: 'Bob Same Time', start: winner.start, end: winner.end },
            bob.token,
          ),
        );
        assert.equal(bobSameSlot.status, 201);

        // Bob cannot update or delete Alice's globally unique BIGSERIAL session ID (returns 404).
        const bobCrossPut = await fetch(
          `${base}/sessions/${winner.id}`,
          jsonReq(
            'PUT',
            { title: 'Hijack', start: winner.start, end: winner.end, version: 1 },
            bob.token,
          ),
        );
        assert.equal(bobCrossPut.status, 404);
        const bobCrossDel = await fetch(
          `${base}/sessions/${winner.id}`,
          jsonReq('DELETE', { version: 1 }, bob.token),
        );
        assert.equal(bobCrossDel.status, 404);

        // 2. Concurrent optimistic PUT race (8 simultaneous version=1 updates on winner.id).
        // Atomic UPDATE ... WHERE id=$4 AND user_id=$5 AND version=$6 guarantees 1 wins (200) and 7 fail (409).
        const updateRace = await Promise.all(
          Array.from({ length: 8 }, (_, i) =>
            fetch(
              `${base}/sessions/${winner.id}`,
              jsonReq(
                'PUT',
                {
                  title: `Winner-Update-${i}`,
                  start: winner.start,
                  end: winner.end,
                  version: 1,
                },
                alice.token,
              ),
            ),
          ),
        );
        const updated200 = updateRace.filter((r) => r.status === 200);
        const stale409 = updateRace.filter((r) => r.status === 409);
        assert.equal(updated200.length, 1, 'exactly one optimistic update may win');
        assert.equal(stale409.length, 7, 'all losing updates must receive 409');
        const updatedSession = (await updated200[0].json()) as StudySession;
        assert.equal(updatedSession.version, 2);

        // Logout revokes token in PostgreSQL.
        const logout = await fetch(`${base}/auth/logout`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${bob.token}` },
        });
        assert.equal(logout.status, 204);
        const revokedReq = await fetch(`${base}/sessions`, {
          headers: { Authorization: `Bearer ${bob.token}` },
        });
        assert.equal(revokedReq.status, 401);
      } finally {
        server.close();
        await once(server, 'close');
      }

      // 3. Persistence across server restart using a brand-new server instance.
      const store2 = new PostgresPlannerStore(pool);
      const server2 = createPlannerServer(store2);
      server2.listen(0, '127.0.0.1');
      await once(server2, 'listening');
      const addr2 = server2.address();
      assert.ok(addr2 && typeof addr2 !== 'string');
      const base2 = `http://127.0.0.1:${addr2.port}`;
      try {
        const login = (await (
          await fetch(
            `${base2}/auth/login`,
            jsonReq('POST', { email: 'alice.pg@ucla.edu', password: 'AlicePgPassword123!' }),
          )
        ).json()) as AuthResult;
        const sessions = (await (
          await fetch(`${base2}/sessions`, {
            headers: { Authorization: `Bearer ${login.token}` },
          })
        ).json()) as StudySession[];
        assert.equal(sessions.length, 2);
        assert.equal(sessions[0].version, 2);
      } finally {
        server2.close();
        await once(server2, 'close');
      }
    } finally {
      await pool.end();
    }
  },
);
