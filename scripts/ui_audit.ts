import { existsSync, readdirSync, statSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { once } from 'node:events';
import { dirname, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { gzipSync } from 'node:zlib';
import { readFileSync } from 'node:fs';
import pg from 'pg';
import { runMigrations } from '../src/db/migrate.ts';
import { MemoryPlannerStore } from '../src/memory_store.ts';
import { PostgresPlannerStore } from '../src/pg_store.ts';
import { createPlannerServer } from '../src/server.ts';
import type { PlannerStore } from '../src/store.ts';
import { PlannerApiClient } from '../web/src/api.ts';

function parseArg(name: string, fallback: string): string {
  const idx = process.argv.indexOf(name);
  return idx !== -1 && idx + 1 < process.argv.length ? process.argv[idx + 1] : fallback;
}

async function main(): Promise<void> {
  const reportPath = parseArg('--report', '');
  const databaseUrl = parseArg('--database-url', process.env.DATABASE_URL ?? '');
  const staticDir = resolve(process.cwd(), 'dist/public');
  const indexHtmlPath = resolve(staticDir, 'index.html');
  const assetsDir = resolve(staticDir, 'assets');

  if (!existsSync(indexHtmlPath) || !existsSync(assetsDir)) {
    throw new Error('dist/public bundle missing; run `npm run build` first');
  }

  const assetEntries = readdirSync(assetsDir)
    .filter((f) => f.endsWith('.js') || f.endsWith('.css'))
    .sort()
    .map((file) => {
      const fullPath = resolve(assetsDir, file);
      const raw = readFileSync(fullPath);
      return {
        file,
        raw_bytes: statSync(fullPath).size,
        gzip_bytes: gzipSync(raw, { level: 9 }).length,
      };
    });

  let store: PlannerStore;
  if (databaseUrl) {
    const pool = new pg.Pool({ connectionString: databaseUrl });
    await runMigrations(pool);
    await pool.query('TRUNCATE auth_tokens, study_sessions, users RESTART IDENTITY CASCADE');
    store = new PostgresPlannerStore(pool);
  } else {
    store = new MemoryPlannerStore();
  }

  const server = createPlannerServer(store, { staticDir });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('Unexpected server address');
  }
  const base = `http://127.0.0.1:${address.port}`;

  try {
    const tHtml0 = performance.now();
    const htmlRes = await fetch(`${base}/`);
    const htmlBody = await htmlRes.text();
    const htmlLatencyMs = Number((performance.now() - tHtml0).toFixed(3));

    const jsEntry = assetEntries.find((a) => a.file.endsWith('.js'));
    if (!jsEntry) throw new Error('Expected built JS asset');
    const tAsset0 = performance.now();
    const assetRes = await fetch(`${base}/assets/${jsEntry.file}`);
    await assetRes.arrayBuffer();
    const assetLatencyMs = Number((performance.now() - tAsset0).toFixed(3));

    const traversalRes = await fetch(`${base}/assets/%2e%2e/%2e%2e/package.json`);

    // End-to-end typed web client flow against live server.
    const client = new PlannerApiClient({ baseUrl: base, fetchImpl: globalThis.fetch });
    const tFlow0 = performance.now();
    const health = await client.health();
    const auth = await client.register('ui-audit@ucla.edu', 'StrongPassword123!');
    const created = await client.createSession(auth.token, {
      title: 'CS 111 Study Block',
      start: 1_800_000_000_000,
      end: 1_800_003_600_000,
    });
    const updated = await client.updateSession(auth.token, created.id, {
      title: 'CS 111 Study Block (Updated)',
      start: created.start,
      end: created.end,
      version: created.version,
    });
    const list = await client.listSessions(auth.token);
    await client.deleteSession(auth.token, updated.id, updated.version);
    await client.logout(auth.token);
    const flowLatencyMs = Number((performance.now() - tFlow0).toFixed(3));

    const report = {
      audit: 'collaborative-university-planner-web-ui-and-static-security',
      storage: store.storageType,
      node_version: process.version,
      bundle: {
        index_html_bytes: Buffer.byteLength(htmlBody, 'utf8'),
        assets: assetEntries,
        total_raw_bytes: assetEntries.reduce((sum, a) => sum + a.raw_bytes, 0),
        total_gzip_bytes: assetEntries.reduce((sum, a) => sum + a.gzip_bytes, 0),
      },
      http_security: {
        index_status: htmlRes.status,
        asset_status: assetRes.status,
        traversal_status: traversalRes.status,
        content_security_policy: htmlRes.headers.get('content-security-policy'),
        x_frame_options: htmlRes.headers.get('x-frame-options'),
        x_content_type_options: htmlRes.headers.get('x-content-type-options'),
        referrer_policy: htmlRes.headers.get('referrer-policy'),
        index_cache_control: htmlRes.headers.get('cache-control'),
        asset_cache_control: assetRes.headers.get('cache-control'),
      },
      measured_latency_ms: {
        index_html_get: htmlLatencyMs,
        js_bundle_get: assetLatencyMs,
        full_auth_crud_logout_flow: flowLatencyMs,
      },
      verified_flow: {
        health_storage: health.storage,
        sessions_listed: list.length,
        updated_version: updated.version,
      },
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
