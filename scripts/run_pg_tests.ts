import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

function parseArg(name: string): string | undefined {
  const idx = process.argv.indexOf(name);
  return idx !== -1 && idx + 1 < process.argv.length ? process.argv[idx + 1] : undefined;
}

const useEphemeral = process.argv.includes('--ephemeral-pg');
const benchReport = parseArg('--benchmark-report');
const uiAuditReport = parseArg('--ui-audit-report');
const collabAuditReport = parseArg('--collab-audit-report');
const hardeningAuditReport = parseArg('--hardening-audit-report');
const explicitUrl = parseArg('--database-url') ?? process.env.DATABASE_URL;

const pgEnv = { ...process.env, LC_ALL: 'C' };

function runOrThrow(cmd: string, args: string[], env: NodeJS.ProcessEnv): void {
  const res = spawnSync(cmd, args, { stdio: 'inherit', env });
  if (res.status !== 0) {
    throw new Error(`${cmd} ${args.join(' ')} exited with status ${res.status}`);
  }
}

let tempPgDir: string | null = null;
let databaseUrl = explicitUrl;

try {
  if (useEphemeral) {
    tempPgDir = mkdtempSync(join(tmpdir(), 'planner-pg-'));
    const port = String(55430 + (process.pid % 500));
    runOrThrow('initdb', ['-D', tempPgDir, '--locale=C', '--encoding=UTF8', '--auth=trust', '--no-instructions'], pgEnv);
    runOrThrow(
      'pg_ctl',
      ['-D', tempPgDir, '-l', join(tempPgDir, 'logfile'), '-o', `-k ${tempPgDir} -p ${port}`, 'start'],
      pgEnv,
    );
    runOrThrow('createdb', ['-h', '127.0.0.1', '-p', port, 'planner_test'], pgEnv);
    databaseUrl = `postgres://127.0.0.1:${port}/planner_test`;
  }

  if (!databaseUrl) {
    console.error('Provide DATABASE_URL, --database-url <url>, or --ephemeral-pg');
    process.exit(1);
  }

  const testEnv = { ...process.env, DATABASE_URL: databaseUrl };
  runOrThrow(process.execPath, ['dist/src/db/migrate.js'], testEnv);
  runOrThrow(
    process.execPath,
    [
      '--test',
      '--test-concurrency=1',
      'dist/test/auth.test.js',
      'dist/test/calendar.test.js',
      'dist/test/collaboration.integration.test.js',
      'dist/test/hardening.test.js',
      'dist/test/ical.test.js',
      'dist/test/planner.test.js',
      'dist/test/postgres.integration.test.js',
      'dist/test/privacy.integration.test.js',
      'dist/test/server.test.js',
      'dist/test/ui.integration.test.js',
      'dist/test/ws.test.js',
    ],
    testEnv,
  );

  if (benchReport) {
    runOrThrow(
      process.execPath,
      ['dist/scripts/benchmark.js', '--sessions', '200', '--race', '16', '--report', benchReport],
      testEnv,
    );
  }

  if (uiAuditReport) {
    runOrThrow(
      process.execPath,
      ['dist/scripts/ui_audit.js', '--report', uiAuditReport],
      testEnv,
    );
  }

  if (collabAuditReport) {
    runOrThrow(
      process.execPath,
      ['dist/scripts/collab_audit.js', '--report', collabAuditReport],
      testEnv,
    );
  }

  if (hardeningAuditReport) {
    runOrThrow(
      process.execPath,
      ['dist/scripts/hardening_audit.js', '--report', hardeningAuditReport],
      testEnv,
    );
  }
} finally {
  if (tempPgDir) {
    spawnSync('pg_ctl', ['-D', tempPgDir, 'stop', '-m', 'fast'], { stdio: 'ignore', env: pgEnv });
    rmSync(tempPgDir, { recursive: true, force: true });
  }
}
