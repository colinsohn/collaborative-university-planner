import { mkdir, writeFile } from 'node:fs/promises';
import { once } from 'node:events';
import { dirname } from 'node:path';
import { performance } from 'node:perf_hooks';
import pg from 'pg';
import { runMigrations } from '../src/db/migrate.ts';
import { MemoryPlannerStore } from '../src/memory_store.ts';
import { PostgresPlannerStore } from '../src/pg_store.ts';
import type { StudySession } from '../src/planner.ts';
import { createPlannerServer } from '../src/server.ts';
import type { AuthResult, PlannerStore } from '../src/store.ts';

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.round((sorted.length - 1) * p));
  return Number(sorted[idx].toFixed(3));
}

function parseArg(name: string, fallback: string): string {
  const idx = process.argv.indexOf(name);
  return idx !== -1 && idx + 1 < process.argv.length ? process.argv[idx + 1] : fallback;
}

async function main(): Promise<void> {
  const sessionCount = Number(parseArg('--sessions', '200'));
  const raceConcurrency = Number(parseArg('--race', '16'));
  const reportPath = parseArg('--report', '');
  const databaseUrl = parseArg('--database-url', process.env.DATABASE_URL ?? '');

  let store: PlannerStore;
  let pool: pg.Pool | null = null;
  if (databaseUrl) {
    pool = new pg.Pool({ connectionString: databaseUrl });
    await runMigrations(pool);
    await pool.query('TRUNCATE auth_tokens, study_sessions, users RESTART IDENTITY CASCADE');
    store = new PostgresPlannerStore(pool);
  } else {
    store = new MemoryPlannerStore();
  }

  const server = createPlannerServer(store, { rateLimits: false });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('Unexpected server address');
  }
  const base = `http://127.0.0.1:${address.port}`;

  try {
    const authRes = await fetch(`${base}/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'bench@ucla.edu', password: 'BenchPassword123!' }),
    });
    const auth = (await authRes.json()) as AuthResult;
    const authHeaders = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${auth.token}`,
    };

    // 1. Authenticated non-overlapping session creation.
    const createLats: number[] = [];
    const created: StudySession[] = [];
    const createStart = performance.now();
    for (let i = 0; i < sessionCount; i++) {
      const t0 = performance.now();
      const res = await fetch(`${base}/sessions`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          title: `Study Block ${i}`,
          start: i * 3_600_000,
          end: (i + 1) * 3_600_000,
        }),
      });
      if (res.status !== 201) throw new Error(`Create failed with status ${res.status}`);
      created.push((await res.json()) as StudySession);
      createLats.push(performance.now() - t0);
    }
    const createMs = performance.now() - createStart;

    // 2. Authenticated optimistic updates.
    const updateLats: number[] = [];
    const updateStart = performance.now();
    for (let i = 0; i < created.length; i++) {
      const s = created[i];
      const t0 = performance.now();
      const res = await fetch(`${base}/sessions/${s.id}`, {
        method: 'PUT',
        headers: authHeaders,
        body: JSON.stringify({
          title: `Updated Block ${i}`,
          start: s.start,
          end: s.end,
          version: s.version,
        }),
      });
      if (res.status !== 200) throw new Error(`Update failed with status ${res.status}`);
      updateLats.push(performance.now() - t0);
    }
    const updateMs = performance.now() - updateStart;

    // 3. Authenticated listing.
    const listLats: number[] = [];
    const listOps = 50;
    const listStart = performance.now();
    for (let i = 0; i < listOps; i++) {
      const t0 = performance.now();
      const res = await fetch(`${base}/sessions`, {
        headers: { Authorization: `Bearer ${auth.token}` },
      });
      const rows = (await res.json()) as StudySession[];
      if (rows.length !== sessionCount) {
        throw new Error(`Expected ${sessionCount} rows, got ${rows.length}`);
      }
      listLats.push(performance.now() - t0);
    }
    const listMs = performance.now() - listStart;

    // 4. Concurrent overlapping interval race verification.
    const raceStart = performance.now();
    const raceResponses = await Promise.all(
      Array.from({ length: raceConcurrency }, (_, i) =>
        fetch(`${base}/sessions`, {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({
            title: `Race ${i}`,
            start: 9_000_000_000 + i * 1000,
            end: 9_003_600_000 + i * 1000,
          }),
        }),
      ),
    );
    const raceMs = performance.now() - raceStart;
    const raceCreated = raceResponses.filter((r) => r.status === 201).length;
    const raceConflicts = raceResponses.filter((r) => r.status === 409).length;
    if (raceCreated !== 1 || raceConflicts !== raceConcurrency - 1) {
      throw new Error(
        `Overlap exclusion invariant violated: created=${raceCreated}, conflicts=${raceConflicts}`,
      );
    }

    createLats.sort((a, b) => a - b);
    updateLats.sort((a, b) => a - b);
    listLats.sort((a, b) => a - b);

    const report = {
      benchmark: 'collaborative-university-planner-http-api',
      storage: store.storageType,
      node_version: process.version,
      create_sessions: {
        ops: sessionCount,
        wall_ms: Number(createMs.toFixed(3)),
        ops_per_sec: Number(((sessionCount / createMs) * 1000).toFixed(2)),
        p50_ms: percentile(createLats, 0.5),
        p95_ms: percentile(createLats, 0.95),
        p99_ms: percentile(createLats, 0.99),
      },
      optimistic_updates: {
        ops: sessionCount,
        wall_ms: Number(updateMs.toFixed(3)),
        ops_per_sec: Number(((sessionCount / updateMs) * 1000).toFixed(2)),
        p50_ms: percentile(updateLats, 0.5),
        p95_ms: percentile(updateLats, 0.95),
        p99_ms: percentile(updateLats, 0.99),
      },
      list_sessions: {
        ops: listOps,
        rows_per_list: sessionCount,
        wall_ms: Number(listMs.toFixed(3)),
        ops_per_sec: Number(((listOps / listMs) * 1000).toFixed(2)),
        p50_ms: percentile(listLats, 0.5),
        p95_ms: percentile(listLats, 0.95),
      },
      concurrent_overlap_race: {
        concurrent_requests: raceConcurrency,
        created_201: raceCreated,
        conflicts_409: raceConflicts,
        wall_ms: Number(raceMs.toFixed(3)),
      },
      scope:
        store.storageType === 'postgres'
          ? 'loopback HTTP + PostgreSQL btree_gist exclusion constraints and scrypt bearer auth'
          : 'loopback HTTP + in-memory store (set DATABASE_URL for PostgreSQL benchmark)',
    };

    const json = `${JSON.stringify(report, null, 2)}\n`;
    if (reportPath) {
      await mkdir(dirname(reportPath), { recursive: true });
      await writeFile(reportPath, json, 'utf8');
    }
    process.stdout.write(json);
  } finally {
    server.close();
    await once(server, 'close');
    await store.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
