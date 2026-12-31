import { once } from 'node:events';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { performance } from 'node:perf_hooks';
import pg from 'pg';
import { runMigrations } from '../src/db/migrate.ts';
import { MemoryPlannerStore } from '../src/memory_store.ts';
import { PostgresPlannerStore } from '../src/pg_store.ts';
import { createPlannerServer } from '../src/server.ts';
import type { AuthResult, GroupInvitation, PlannerStore, StudyGroup } from '../src/store.ts';
import { RealtimeHub } from '../src/ws.ts';
import { TestWsClient } from '../test/ws_client.ts';

function parseArg(name: string, fallback: string): string {
  const idx = process.argv.indexOf(name);
  return idx !== -1 && idx + 1 < process.argv.length ? process.argv[idx + 1] : fallback;
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return Number(sorted[Math.max(0, idx)].toFixed(3));
}

function jsonReq(method: string, body?: unknown, token?: string) {
  const headers: Record<string, string> = {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (token) headers.Authorization = `Bearer ${token}`;
  return { method, headers, body: body === undefined ? undefined : JSON.stringify(body) };
}

async function main(): Promise<void> {
  const reportPath = parseArg('--report', '');
  const databaseUrl = parseArg('--database-url', process.env.DATABASE_URL ?? '');
  const eventsCount = Number(parseArg('--events', '50'));
  const subscribersCount = Number(parseArg('--subscribers', '4'));
  const raceConcurrency = Number(parseArg('--race', '16'));

  let store: PlannerStore;
  if (databaseUrl) {
    const pool = new pg.Pool({ connectionString: databaseUrl });
    await runMigrations(pool);
    await pool.query(
      'TRUNCATE calendar_export_consents, group_sessions, group_invitations, group_members, study_groups, auth_tokens, study_sessions, users RESTART IDENTITY CASCADE',
    );
    store = new PostgresPlannerStore(pool);
  } else {
    store = new MemoryPlannerStore();
  }

  const hub = new RealtimeHub({ heartbeatIntervalMs: 0 });
  const server = createPlannerServer(store, { realtimeHub: hub });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Unexpected server address');
  const port = address.port;
  const base = `http://127.0.0.1:${port}`;

  const wsClients: TestWsClient[] = [];
  try {
    // Register owner + N-1 group members.
    const members: AuthResult[] = [];
    for (let i = 0; i < subscribersCount; i += 1) {
      const res = await fetch(
        `${base}/auth/register`,
        jsonReq('POST', { email: `member${i}@ucla.edu`, password: 'StrongPassword123!' }),
      );
      members.push((await res.json()) as AuthResult);
    }

    const owner = members[0];
    const group = (await (
      await fetch(`${base}/groups`, jsonReq('POST', { name: 'CS 111 Distributed Systems' }, owner.token))
    ).json()) as StudyGroup;

    for (let i = 1; i < members.length; i += 1) {
      const inv = (await (
        await fetch(
          `${base}/groups/${group.id}/invitations`,
          jsonReq('POST', { email: members[i].user.email }, owner.token),
        )
      ).json()) as GroupInvitation;
      await fetch(`${base}/invitations/${inv.id}/accept`, jsonReq('POST', undefined, members[i].token));
    }

    // Open live RFC 6455 WebSocket connections for all group members via single-use tickets.
    for (const m of members) {
      const { ticket } = (await (
        await fetch(`${base}/ws/ticket`, jsonReq('POST', undefined, m.token))
      ).json()) as { ticket: string };
      const ws = await TestWsClient.connect(port, `/ws?ticket=${encodeURIComponent(ticket)}`);
      await ws.waitForEvent((e) => e.type === 'connected');
      wsClients.push(ws);
    }

    // Measure end-to-end HTTP POST + WebSocket fan-out delivery latency across all subscribers.
    const fanoutLatenciesMs: number[] = [];
    const tFanoutStart = performance.now();
    for (let i = 0; i < eventsCount; i += 1) {
      const startMs = 1_800_000_000_000 + i * 3_600_000;
      const endMs = startMs + 1_800_000;
      const t0 = performance.now();
      const waitAll = Promise.all(
        wsClients.map((ws) => ws.waitForEvent((e) => e.type === 'group.session.created')),
      );
      const postRes = await fetch(
        `${base}/groups/${group.id}/sessions`,
        jsonReq('POST', { title: `Study Block ${i}`, start: startMs, end: endMs }, owner.token),
      );
      if (postRes.status !== 201) {
        throw new Error(`Expected 201 on group session ${i}, got ${postRes.status}`);
      }
      await waitAll;
      fanoutLatenciesMs.push(performance.now() - t0);
    }
    const fanoutTotalMs = performance.now() - tFanoutStart;
    fanoutLatenciesMs.sort((a, b) => a - b);

    // Measure concurrent overlapping group session race (btree_gist exclusion constraint).
    const tRace0 = performance.now();
    const raceResults = await Promise.all(
      Array.from({ length: raceConcurrency }, (_, i) =>
        fetch(
          `${base}/groups/${group.id}/sessions`,
          jsonReq(
            'POST',
            {
              title: `Overlap Race ${i}`,
              start: 1_900_000_000_000 + i * 500,
              end: 1_900_003_600_000 + i * 500,
            },
            members[i % members.length].token,
          ),
        ),
      ),
    );
    const raceDurationMs = Number((performance.now() - tRace0).toFixed(3));
    const raceCreated = raceResults.filter((r) => r.status === 201).length;
    const raceConflicts = raceResults.filter((r) => r.status === 409).length;

    // Verify consent-gated RFC 5545 .ics export.
    const blockedStatus = (
      await fetch(`${base}/export/calendar.ics`, jsonReq('GET', undefined, owner.token))
    ).status;
    await fetch(
      `${base}/export/consent`,
      jsonReq('PUT', { icalExportEnabled: true, includeGroupSessions: true }, owner.token),
    );
    const tIcs0 = performance.now();
    const icsRes = await fetch(`${base}/export/calendar.ics`, jsonReq('GET', undefined, owner.token));
    const icsText = await icsRes.text();
    const icsLatencyMs = Number((performance.now() - tIcs0).toFixed(3));
    const veventCount = (icsText.match(/BEGIN:VEVENT/g) ?? []).length;

    const report = {
      audit: 'collaborative-university-planner-groups-websockets-ical',
      storage: store.storageType,
      node_version: process.version,
      websocket_fanout: {
        subscribers: subscribersCount,
        group_sessions_published: eventsCount,
        total_frames_delivered: eventsCount * subscribersCount,
        throughput_publishes_per_sec: Number(((eventsCount / fanoutTotalMs) * 1000).toFixed(2)),
        latency_ms: {
          p50: percentile(fanoutLatenciesMs, 50),
          p95: percentile(fanoutLatenciesMs, 95),
          p99: percentile(fanoutLatenciesMs, 99),
        },
      },
      concurrent_group_overlap_race: {
        concurrency: raceConcurrency,
        created_201: raceCreated,
        conflicts_409: raceConflicts,
        duration_ms: raceDurationMs,
      },
      consent_gated_ical_export: {
        blocked_without_consent_status: blockedStatus,
        consented_export_status: icsRes.status,
        exported_vevents: veventCount,
        export_bytes: Buffer.byteLength(icsText, 'utf8'),
        export_latency_ms: icsLatencyMs,
        crlf_compliant: !/(?<!\r)\n/.test(icsText),
      },
    };

    const json = `${JSON.stringify(report, null, 2)}\n`;
    if (reportPath) {
      await mkdir(dirname(reportPath), { recursive: true });
      await writeFile(reportPath, json, 'utf8');
    }
    process.stdout.write(json);
  } finally {
    for (const ws of wsClients) ws.close();
    hub.closeAll();
    server.close();
    await once(server, 'close');
    await store.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
