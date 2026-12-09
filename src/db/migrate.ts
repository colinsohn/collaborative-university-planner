import { readdir, readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import pg from 'pg';

const MIGRATION_LOCK_KEY = 728_194_01;

function defaultMigrationsDir(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  // Handles both src/db/migrate.ts and dist/src/db/migrate.js layouts.
  const candidate = resolve(here, '..', '..', 'db', 'migrations');
  if (candidate.includes('/dist/')) {
    return resolve(here, '..', '..', '..', 'db', 'migrations');
  }
  return candidate;
}

export async function runMigrations(
  pool: pg.Pool,
  migrationsDir: string = defaultMigrationsDir(),
): Promise<string[]> {
  const files = (await readdir(migrationsDir))
    .filter((f) => f.endsWith('.sql'))
    .sort((a, b) => a.localeCompare(b));

  const client = await pool.connect();
  const appliedNow: string[] = [];
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock($1)', [MIGRATION_LOCK_KEY]);
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version TEXT PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )
    `);

    const existing = await client.query<{ version: string }>(
      'SELECT version FROM schema_migrations',
    );
    const applied = new Set(existing.rows.map((r) => r.version));

    for (const file of files) {
      if (applied.has(file)) continue;
      const sql = await readFile(resolve(migrationsDir, file), 'utf8');
      await client.query(sql);
      await client.query('INSERT INTO schema_migrations (version) VALUES ($1)', [file]);
      appliedNow.push(file);
    }

    await client.query('COMMIT');
    return appliedNow;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const flagIdx = process.argv.indexOf('--database-url');
  const databaseUrl =
    (flagIdx !== -1 && flagIdx + 1 < process.argv.length ? process.argv[flagIdx + 1] : undefined) ??
    process.env.DATABASE_URL;
  if (!databaseUrl) {
    console.error('DATABASE_URL or --database-url is required to run migrations');
    process.exit(1);
  }
  const pool = new pg.Pool({ connectionString: databaseUrl });
  runMigrations(pool)
    .then((applied) => {
      console.log(
        applied.length > 0
          ? `Applied migrations: ${applied.join(', ')}`
          : 'Schema is already up to date',
      );
    })
    .finally(() => pool.end());
}
