import { randomUUID } from 'node:crypto';
import pg from 'pg';
import {
  DUMMY_PASSWORD_HASH,
  generateSessionToken,
  hashPassword,
  hashSessionToken,
  normalizeEmail,
  validatePassword,
  verifyPassword,
} from './auth.ts';
import { PlannerError, type StudySession } from './planner.ts';
import {
  DEFAULT_TOKEN_TTL_MS,
  validateExpectedVersion,
  validateSessionInput,
  type AuthResult,
  type PlannerStore,
  type User,
} from './store.ts';

type PgSessionRow = {
  id: string;
  title: string;
  start_ms: string;
  end_ms: string;
  version: number;
};

type PgError = { code?: string };

function isPgError(err: unknown, code: string): boolean {
  return Boolean(err && typeof err === 'object' && (err as PgError).code === code);
}

function rowToSession(row: PgSessionRow): StudySession {
  return {
    id: String(row.id),
    title: row.title,
    start: Number(row.start_ms),
    end: Number(row.end_ms),
    version: Number(row.version),
  };
}

function parseSessionId(id: string): string | null {
  return /^[1-9]\d{0,18}$/.test(id) ? id : null;
}

export class PostgresPlannerStore implements PlannerStore {
  readonly storageType = 'postgres' as const;
  readonly pool: pg.Pool;
  private readonly tokenTtlMs: number;

  constructor(pool: pg.Pool, options?: { tokenTtlMs?: number }) {
    this.pool = pool;
    this.tokenTtlMs = options?.tokenTtlMs ?? DEFAULT_TOKEN_TTL_MS;
  }

  async ping(): Promise<void> {
    await this.pool.query('SELECT 1');
  }

  private async issueToken(client: pg.Pool | pg.PoolClient, user: User): Promise<AuthResult> {
    const token = generateSessionToken();
    const tokenHash = hashSessionToken(token);
    const expiresAt = new Date(Date.now() + this.tokenTtlMs);
    await client.query(
      'INSERT INTO auth_tokens (token_hash, user_id, expires_at) VALUES ($1, $2, $3)',
      [tokenHash, user.id, expiresAt.toISOString()],
    );
    return {
      user: { id: user.id, email: user.email },
      token,
      expiresAt: expiresAt.toISOString(),
    };
  }

  async register(emailInput: unknown, passwordInput: unknown): Promise<AuthResult> {
    const email = normalizeEmail(emailInput);
    const password = validatePassword(passwordInput);
    const passwordHash = await hashPassword(password);
    const userId = randomUUID();

    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        'INSERT INTO users (id, email, password_hash) VALUES ($1, $2, $3)',
        [userId, email, passwordHash],
      );
      const auth = await this.issueToken(client, { id: userId, email });
      await client.query('COMMIT');
      return auth;
    } catch (err) {
      await client.query('ROLLBACK');
      if (isPgError(err, '23505')) {
        throw new PlannerError(409, 'Email is already registered');
      }
      throw err;
    } finally {
      client.release();
    }
  }

  async login(emailInput: unknown, passwordInput: unknown): Promise<AuthResult> {
    const email = normalizeEmail(emailInput);
    const password = typeof passwordInput === 'string' ? passwordInput : '';
    const res = await this.pool.query<{ id: string; email: string; password_hash: string }>(
      'SELECT id, email, password_hash FROM users WHERE email = $1',
      [email],
    );
    const record = res.rows[0];
    const ok = await verifyPassword(password, record ? record.password_hash : DUMMY_PASSWORD_HASH);
    if (!record || !ok) {
      throw new PlannerError(401, 'Invalid email or password');
    }
    return this.issueToken(this.pool, { id: record.id, email: record.email });
  }

  async authenticate(rawToken: string): Promise<User | null> {
    const tokenHash = hashSessionToken(rawToken);
    const res = await this.pool.query<{ id: string; email: string }>(
      `SELECT u.id, u.email
         FROM auth_tokens t
         JOIN users u ON u.id = t.user_id
        WHERE t.token_hash = $1
          AND t.revoked_at IS NULL
          AND t.expires_at > now()`,
      [tokenHash],
    );
    const row = res.rows[0];
    return row ? { id: row.id, email: row.email } : null;
  }

  async revokeToken(rawToken: string): Promise<void> {
    const tokenHash = hashSessionToken(rawToken);
    await this.pool.query(
      'UPDATE auth_tokens SET revoked_at = now() WHERE token_hash = $1 AND revoked_at IS NULL',
      [tokenHash],
    );
  }

  async listSessions(userId: string): Promise<StudySession[]> {
    const res = await this.pool.query<PgSessionRow>(
      `SELECT id::text, title, start_ms::text, end_ms::text, version
         FROM study_sessions
        WHERE user_id = $1
        ORDER BY start_ms ASC, id ASC`,
      [userId],
    );
    return res.rows.map(rowToSession);
  }

  async createSession(userId: string, input: unknown): Promise<StudySession> {
    const fields = validateSessionInput(input);
    try {
      const res = await this.pool.query<PgSessionRow>(
        `INSERT INTO study_sessions (user_id, title, start_ms, end_ms)
         VALUES ($1, $2, $3, $4)
         RETURNING id::text, title, start_ms::text, end_ms::text, version`,
        [userId, fields.title, fields.start, fields.end],
      );
      return rowToSession(res.rows[0]);
    } catch (err) {
      if (isPgError(err, '23P01')) {
        throw new PlannerError(409, 'Session overlaps an existing session');
      }
      throw err;
    }
  }

  async updateSession(
    userId: string,
    id: string,
    expectedVersion: unknown,
    input: unknown,
  ): Promise<StudySession> {
    const version = validateExpectedVersion(expectedVersion);
    const fields = validateSessionInput(input);
    const numericId = parseSessionId(id);
    if (!numericId) {
      throw new PlannerError(404, 'Session not found');
    }

    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const updated = await client.query<PgSessionRow>(
        `UPDATE study_sessions
            SET title = $1,
                start_ms = $2,
                end_ms = $3,
                version = version + 1,
                updated_at = now()
          WHERE id = $4
            AND user_id = $5
            AND version = $6
          RETURNING id::text, title, start_ms::text, end_ms::text, version`,
        [fields.title, fields.start, fields.end, numericId, userId, version],
      );
      if (updated.rowCount === 1) {
        await client.query('COMMIT');
        return rowToSession(updated.rows[0]);
      }

      // Disambiguate stale version vs. missing/unowned session without leaking other users' IDs.
      const owned = await client.query(
        'SELECT 1 FROM study_sessions WHERE id = $1 AND user_id = $2',
        [numericId, userId],
      );
      await client.query('COMMIT');
      if (owned.rowCount === 1) {
        throw new PlannerError(409, 'Stale version; refresh before editing');
      }
      throw new PlannerError(404, 'Session not found');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      if (isPgError(err, '23P01')) {
        throw new PlannerError(409, 'Session overlaps an existing session');
      }
      throw err;
    } finally {
      client.release();
    }
  }

  async deleteSession(userId: string, id: string, expectedVersion: unknown): Promise<void> {
    const version = validateExpectedVersion(expectedVersion);
    const numericId = parseSessionId(id);
    if (!numericId) {
      throw new PlannerError(404, 'Session not found');
    }

    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const deleted = await client.query(
        `DELETE FROM study_sessions
          WHERE id = $1
            AND user_id = $2
            AND version = $3
          RETURNING id`,
        [numericId, userId, version],
      );
      if (deleted.rowCount === 1) {
        await client.query('COMMIT');
        return;
      }

      const owned = await client.query(
        'SELECT 1 FROM study_sessions WHERE id = $1 AND user_id = $2',
        [numericId, userId],
      );
      await client.query('COMMIT');
      if (owned.rowCount === 1) {
        throw new PlannerError(409, 'Stale version; refresh before deleting');
      }
      throw new PlannerError(404, 'Session not found');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}
