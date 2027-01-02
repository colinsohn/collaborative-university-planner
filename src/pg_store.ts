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
  DEFAULT_RETENTION_DAYS,
  DEFAULT_TOKEN_TTL_MS,
  validateExpectedVersion,
  validateExportConsentInput,
  validateGroupName,
  validatePrivacyPreferencesInput,
  validateSessionInput,
  type AuthResult,
  type CalendarExportConsent,
  type GroupInvitation,
  type GroupMember,
  type GroupRole,
  type GroupSession,
  type InvitationStatus,
  type PlannerStore,
  type PrivacyPreferences,
  type PurgeResult,
  type StudyGroup,
  type User,
  type UserDataExport,
} from './store.ts';

type PgSessionRow = {
  id: string;
  title: string;
  start_ms: string;
  end_ms: string;
  version: number;
};

type PgGroupSessionRow = PgSessionRow & {
  group_id: string;
  created_by_user_id: string;
};

type PgInvitationRow = {
  id: string;
  group_id: string;
  group_name: string;
  invited_email: string;
  invited_by_email: string;
  status: InvitationStatus;
  created_at: Date | string;
  responded_at: Date | string | null;
};

type PgError = { code?: string };

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isPgError(err: unknown, code: string): boolean {
  return Boolean(err && typeof err === 'object' && (err as PgError).code === code);
}

function toIso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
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

function rowToGroupSession(row: PgGroupSessionRow): GroupSession {
  return {
    ...rowToSession(row),
    groupId: row.group_id,
    createdByUserId: row.created_by_user_id,
  };
}

function rowToInvitation(row: PgInvitationRow): GroupInvitation {
  return {
    id: row.id,
    groupId: row.group_id,
    groupName: row.group_name,
    invitedEmail: row.invited_email,
    invitedByEmail: row.invited_by_email,
    status: row.status,
    createdAt: toIso(row.created_at),
    respondedAt: row.responded_at ? toIso(row.responded_at) : null,
  };
}

function parseSessionId(id: string): string | null {
  return /^[1-9]\d{0,18}$/.test(id) ? id : null;
}

function parseUuid(id: string): string | null {
  return UUID_RE.test(id) ? id.toLowerCase() : null;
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

  private async getMembershipRole(
    client: pg.Pool | pg.PoolClient,
    groupId: string,
    userId: string,
  ): Promise<GroupRole | null> {
    const validGroupId = parseUuid(groupId);
    if (!validGroupId) return null;
    const res = await client.query<{ role: GroupRole }>(
      'SELECT role FROM group_members WHERE group_id = $1 AND user_id = $2',
      [validGroupId, userId],
    );
    return res.rows[0]?.role ?? null;
  }

  private async requireMember(
    client: pg.Pool | pg.PoolClient,
    groupId: string,
    userId: string,
  ): Promise<{ groupId: string; role: GroupRole }> {
    const validGroupId = parseUuid(groupId);
    if (!validGroupId) {
      throw new PlannerError(404, 'Study group not found');
    }
    const role = await this.getMembershipRole(client, validGroupId, userId);
    if (!role) {
      throw new PlannerError(404, 'Study group not found');
    }
    return { groupId: validGroupId, role };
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

  async findUserByEmail(emailInput: string): Promise<User | null> {
    const res = await this.pool.query<{ id: string; email: string }>(
      'SELECT id, email FROM users WHERE email = $1',
      [emailInput.trim().toLowerCase()],
    );
    return res.rows[0] ?? null;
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

  async createGroup(userId: string, nameInput: unknown): Promise<StudyGroup> {
    const name = validateGroupName(nameInput);
    const groupId = randomUUID();
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const groupRes = await client.query<{
        id: string;
        name: string;
        owner_user_id: string;
        created_at: Date | string;
      }>(
        `INSERT INTO study_groups (id, name, owner_user_id)
         VALUES ($1, $2, $3)
         RETURNING id, name, owner_user_id, created_at`,
        [groupId, name, userId],
      );
      const memberRes = await client.query<{ joined_at: Date | string }>(
        `INSERT INTO group_members (group_id, user_id, role)
         VALUES ($1, $2, 'owner')
         RETURNING joined_at`,
        [groupId, userId],
      );
      const userRes = await client.query<{ email: string }>(
        'SELECT email FROM users WHERE id = $1',
        [userId],
      );
      await client.query('COMMIT');

      const g = groupRes.rows[0];
      return {
        id: g.id,
        name: g.name,
        ownerUserId: g.owner_user_id,
        role: 'owner',
        createdAt: toIso(g.created_at),
        members: [
          {
            userId,
            email: userRes.rows[0]?.email ?? '',
            role: 'owner',
            joinedAt: toIso(memberRes.rows[0].joined_at),
          },
        ],
      };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  async listGroups(userId: string): Promise<StudyGroup[]> {
    const groupsRes = await this.pool.query<{
      id: string;
      name: string;
      owner_user_id: string;
      role: GroupRole;
      created_at: Date | string;
    }>(
      `SELECT g.id, g.name, g.owner_user_id, gm.role, g.created_at
         FROM group_members gm
         JOIN study_groups g ON g.id = gm.group_id
        WHERE gm.user_id = $1
        ORDER BY g.created_at ASC, g.name ASC`,
      [userId],
    );
    if (groupsRes.rows.length === 0) {
      return [];
    }
    const groupIds = groupsRes.rows.map((r) => r.id);
    const membersRes = await this.pool.query<{
      group_id: string;
      user_id: string;
      email: string;
      role: GroupRole;
      joined_at: Date | string;
    }>(
      `SELECT gm.group_id, gm.user_id, u.email, gm.role, gm.joined_at
         FROM group_members gm
         JOIN users u ON u.id = gm.user_id
        WHERE gm.group_id = ANY($1::uuid[])
        ORDER BY gm.joined_at ASC, u.email ASC`,
      [groupIds],
    );

    const membersByGroup = new Map<string, GroupMember[]>();
    for (const row of membersRes.rows) {
      let arr = membersByGroup.get(row.group_id);
      if (!arr) {
        arr = [];
        membersByGroup.set(row.group_id, arr);
      }
      arr.push({
        userId: row.user_id,
        email: row.email,
        role: row.role,
        joinedAt: toIso(row.joined_at),
      });
    }

    return groupsRes.rows.map((g) => ({
      id: g.id,
      name: g.name,
      ownerUserId: g.owner_user_id,
      role: g.role,
      createdAt: toIso(g.created_at),
      members: membersByGroup.get(g.id) ?? [],
    }));
  }

  async getGroupMemberIds(groupId: string): Promise<string[]> {
    const validGroupId = parseUuid(groupId);
    if (!validGroupId) return [];
    const res = await this.pool.query<{ user_id: string }>(
      'SELECT user_id FROM group_members WHERE group_id = $1',
      [validGroupId],
    );
    return res.rows.map((r) => r.user_id);
  }

  async inviteToGroup(
    ownerUserId: string,
    groupId: string,
    invitedEmailInput: unknown,
  ): Promise<GroupInvitation> {
    const { groupId: validGroupId, role } = await this.requireMember(this.pool, groupId, ownerUserId);
    if (role !== 'owner') {
      throw new PlannerError(403, 'Only group owners can manage invitations');
    }
    const invitedEmail = normalizeEmail(invitedEmailInput);

    // Prevent inviting someone who is already a member.
    const existingMember = await this.pool.query(
      `SELECT 1
         FROM group_members gm
         JOIN users u ON u.id = gm.user_id
        WHERE gm.group_id = $1 AND u.email = $2`,
      [validGroupId, invitedEmail],
    );
    if (existingMember.rowCount === 1) {
      throw new PlannerError(409, 'User is already a member of this study group');
    }

    const inviteId = randomUUID();
    try {
      const inserted = await this.pool.query<PgInvitationRow>(
        `WITH ins AS (
           INSERT INTO group_invitations (id, group_id, invited_email, invited_by_user_id, status)
           VALUES ($1, $2, $3, $4, 'pending')
           RETURNING *
         )
         SELECT ins.id,
                ins.group_id,
                g.name AS group_name,
                ins.invited_email,
                u.email AS invited_by_email,
                ins.status,
                ins.created_at,
                ins.responded_at
           FROM ins
           JOIN study_groups g ON g.id = ins.group_id
           JOIN users u ON u.id = ins.invited_by_user_id`,
        [inviteId, validGroupId, invitedEmail, ownerUserId],
      );
      return rowToInvitation(inserted.rows[0]);
    } catch (err) {
      if (isPgError(err, '23505')) {
        throw new PlannerError(409, 'A pending invitation already exists for this email');
      }
      throw err;
    }
  }

  async listPendingInvitations(userEmail: string): Promise<GroupInvitation[]> {
    const res = await this.pool.query<PgInvitationRow>(
      `SELECT inv.id,
              inv.group_id,
              g.name AS group_name,
              inv.invited_email,
              u.email AS invited_by_email,
              inv.status,
              inv.created_at,
              inv.responded_at
         FROM group_invitations inv
         JOIN study_groups g ON g.id = inv.group_id
         JOIN users u ON u.id = inv.invited_by_user_id
        WHERE inv.invited_email = $1
          AND inv.status = 'pending'
        ORDER BY inv.created_at ASC, inv.id ASC`,
      [userEmail.trim().toLowerCase()],
    );
    return res.rows.map(rowToInvitation);
  }

  async respondToInvitation(
    user: User,
    invitationId: string,
    decision: 'accept' | 'decline',
  ): Promise<GroupInvitation> {
    const validId = parseUuid(invitationId);
    if (!validId) {
      throw new PlannerError(404, 'Invitation not found');
    }
    const targetStatus: InvitationStatus = decision === 'accept' ? 'accepted' : 'declined';
    const email = user.email.trim().toLowerCase();

    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const updated = await client.query<PgInvitationRow>(
        `WITH upd AS (
           UPDATE group_invitations
              SET status = $1,
                  responded_at = now()
            WHERE id = $2
              AND invited_email = $3
              AND status = 'pending'
            RETURNING *
         )
         SELECT upd.id,
                upd.group_id,
                g.name AS group_name,
                upd.invited_email,
                u.email AS invited_by_email,
                upd.status,
                upd.created_at,
                upd.responded_at
           FROM upd
           JOIN study_groups g ON g.id = upd.group_id
           JOIN users u ON u.id = upd.invited_by_user_id`,
        [targetStatus, validId, email],
      );

      if (updated.rowCount === 1) {
        const inv = rowToInvitation(updated.rows[0]);
        if (decision === 'accept') {
          await client.query(
            `INSERT INTO group_members (group_id, user_id, role)
             VALUES ($1, $2, 'member')
             ON CONFLICT (group_id, user_id) DO NOTHING`,
            [inv.groupId, user.id],
          );
        }
        await client.query('COMMIT');
        return inv;
      }

      const existing = await client.query<{ status: InvitationStatus }>(
        'SELECT status FROM group_invitations WHERE id = $1 AND invited_email = $2',
        [validId, email],
      );
      await client.query('COMMIT');
      if (existing.rowCount === 1) {
        throw new PlannerError(409, 'Invitation has already been processed');
      }
      throw new PlannerError(404, 'Invitation not found');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  async revokeInvitation(ownerUserId: string, groupId: string, invitationId: string): Promise<void> {
    const { groupId: validGroupId, role } = await this.requireMember(this.pool, groupId, ownerUserId);
    if (role !== 'owner') {
      throw new PlannerError(403, 'Only group owners can manage invitations');
    }
    const validInviteId = parseUuid(invitationId);
    if (!validInviteId) {
      throw new PlannerError(404, 'Invitation not found');
    }
    const res = await this.pool.query(
      `UPDATE group_invitations
          SET status = 'revoked',
              responded_at = now()
        WHERE id = $1
          AND group_id = $2
          AND status = 'pending'`,
      [validInviteId, validGroupId],
    );
    if (res.rowCount === 1) {
      return;
    }
    const exists = await this.pool.query(
      'SELECT 1 FROM group_invitations WHERE id = $1 AND group_id = $2',
      [validInviteId, validGroupId],
    );
    if (exists.rowCount === 1) {
      throw new PlannerError(409, 'Only pending invitations can be revoked');
    }
    throw new PlannerError(404, 'Invitation not found');
  }

  async leaveGroup(userId: string, groupId: string): Promise<void> {
    const { groupId: validGroupId, role } = await this.requireMember(this.pool, groupId, userId);
    if (role === 'owner') {
      throw new PlannerError(400, 'Group owner cannot leave their own study group');
    }
    await this.pool.query(
      'DELETE FROM group_members WHERE group_id = $1 AND user_id = $2',
      [validGroupId, userId],
    );
  }

  async listGroupSessions(userId: string, groupId: string): Promise<GroupSession[]> {
    const { groupId: validGroupId } = await this.requireMember(this.pool, groupId, userId);
    const res = await this.pool.query<PgGroupSessionRow>(
      `SELECT id::text, group_id, created_by_user_id, title, start_ms::text, end_ms::text, version
         FROM group_sessions
        WHERE group_id = $1
        ORDER BY start_ms ASC, id ASC`,
      [validGroupId],
    );
    return res.rows.map(rowToGroupSession);
  }

  async createGroupSession(
    userId: string,
    groupId: string,
    input: unknown,
  ): Promise<GroupSession> {
    const { groupId: validGroupId } = await this.requireMember(this.pool, groupId, userId);
    const fields = validateSessionInput(input);
    try {
      const res = await this.pool.query<PgGroupSessionRow>(
        `INSERT INTO group_sessions (group_id, created_by_user_id, title, start_ms, end_ms)
         VALUES ($1, $2, $3, $4, $5)
         RETURNING id::text, group_id, created_by_user_id, title, start_ms::text, end_ms::text, version`,
        [validGroupId, userId, fields.title, fields.start, fields.end],
      );
      return rowToGroupSession(res.rows[0]);
    } catch (err) {
      if (isPgError(err, '23P01')) {
        throw new PlannerError(409, 'Session overlaps an existing session');
      }
      throw err;
    }
  }

  async updateGroupSession(
    userId: string,
    groupId: string,
    sessionId: string,
    expectedVersion: unknown,
    input: unknown,
  ): Promise<GroupSession> {
    const version = validateExpectedVersion(expectedVersion);
    const fields = validateSessionInput(input);
    const numericId = parseSessionId(sessionId);

    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const { groupId: validGroupId } = await this.requireMember(client, groupId, userId);
      if (!numericId) {
        await client.query('COMMIT');
        throw new PlannerError(404, 'Session not found');
      }

      const updated = await client.query<PgGroupSessionRow>(
        `UPDATE group_sessions
            SET title = $1,
                start_ms = $2,
                end_ms = $3,
                version = version + 1,
                updated_at = now()
          WHERE id = $4
            AND group_id = $5
            AND version = $6
          RETURNING id::text, group_id, created_by_user_id, title, start_ms::text, end_ms::text, version`,
        [fields.title, fields.start, fields.end, numericId, validGroupId, version],
      );
      if (updated.rowCount === 1) {
        await client.query('COMMIT');
        return rowToGroupSession(updated.rows[0]);
      }

      const exists = await client.query(
        'SELECT 1 FROM group_sessions WHERE id = $1 AND group_id = $2',
        [numericId, validGroupId],
      );
      await client.query('COMMIT');
      if (exists.rowCount === 1) {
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

  async deleteGroupSession(
    userId: string,
    groupId: string,
    sessionId: string,
    expectedVersion: unknown,
  ): Promise<void> {
    const version = validateExpectedVersion(expectedVersion);
    const numericId = parseSessionId(sessionId);

    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const { groupId: validGroupId } = await this.requireMember(client, groupId, userId);
      if (!numericId) {
        await client.query('COMMIT');
        throw new PlannerError(404, 'Session not found');
      }

      const deleted = await client.query(
        `DELETE FROM group_sessions
          WHERE id = $1
            AND group_id = $2
            AND version = $3
          RETURNING id`,
        [numericId, validGroupId, version],
      );
      if (deleted.rowCount === 1) {
        await client.query('COMMIT');
        return;
      }

      const exists = await client.query(
        'SELECT 1 FROM group_sessions WHERE id = $1 AND group_id = $2',
        [numericId, validGroupId],
      );
      await client.query('COMMIT');
      if (exists.rowCount === 1) {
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

  async getExportConsent(userId: string): Promise<CalendarExportConsent> {
    const res = await this.pool.query<{
      ical_export_enabled: boolean;
      include_group_sessions: boolean;
      updated_at: Date | string;
    }>(
      `SELECT ical_export_enabled, include_group_sessions, updated_at
         FROM calendar_export_consents
        WHERE user_id = $1`,
      [userId],
    );
    const row = res.rows[0];
    if (!row) {
      return { icalExportEnabled: false, includeGroupSessions: false, updatedAt: null };
    }
    return {
      icalExportEnabled: row.ical_export_enabled,
      includeGroupSessions: row.include_group_sessions,
      updatedAt: toIso(row.updated_at),
    };
  }

  async setExportConsent(userId: string, input: unknown): Promise<CalendarExportConsent> {
    const parsed = validateExportConsentInput(input);
    const res = await this.pool.query<{
      ical_export_enabled: boolean;
      include_group_sessions: boolean;
      updated_at: Date | string;
    }>(
      `INSERT INTO calendar_export_consents (user_id, ical_export_enabled, include_group_sessions, updated_at)
       VALUES ($1, $2, $3, now())
       ON CONFLICT (user_id)
       DO UPDATE SET ical_export_enabled = EXCLUDED.ical_export_enabled,
                     include_group_sessions = EXCLUDED.include_group_sessions,
                     updated_at = now()
       RETURNING ical_export_enabled, include_group_sessions, updated_at`,
      [userId, parsed.icalExportEnabled, parsed.includeGroupSessions],
    );
    const row = res.rows[0];
    return {
      icalExportEnabled: row.ical_export_enabled,
      includeGroupSessions: row.include_group_sessions,
      updatedAt: toIso(row.updated_at),
    };
  }

  async getPrivacyPreferences(userId: string): Promise<PrivacyPreferences> {
    const res = await this.pool.query<{
      session_retention_days: number;
      updated_at: Date | string;
    }>(
      `SELECT session_retention_days, updated_at
         FROM privacy_preferences
        WHERE user_id = $1`,
      [userId],
    );
    const row = res.rows[0];
    if (!row) {
      return { sessionRetentionDays: DEFAULT_RETENTION_DAYS, updatedAt: null };
    }
    return {
      sessionRetentionDays: Number(row.session_retention_days),
      updatedAt: toIso(row.updated_at),
    };
  }

  async setPrivacyPreferences(userId: string, input: unknown): Promise<PrivacyPreferences> {
    const parsed = validatePrivacyPreferencesInput(input);
    const res = await this.pool.query<{
      session_retention_days: number;
      updated_at: Date | string;
    }>(
      `INSERT INTO privacy_preferences (user_id, session_retention_days, updated_at)
       VALUES ($1, $2, now())
       ON CONFLICT (user_id)
       DO UPDATE SET session_retention_days = EXCLUDED.session_retention_days,
                     updated_at = now()
       RETURNING session_retention_days, updated_at`,
      [userId, parsed.sessionRetentionDays],
    );
    const row = res.rows[0];
    return {
      sessionRetentionDays: Number(row.session_retention_days),
      updatedAt: toIso(row.updated_at),
    };
  }

  async exportUserData(user: User): Promise<UserDataExport> {
    const [privacyPreferences, exportConsent, personalSessions, groups, pendingInvitations] =
      await Promise.all([
        this.getPrivacyPreferences(user.id),
        this.getExportConsent(user.id),
        this.listSessions(user.id),
        this.listGroups(user.id),
        this.listPendingInvitations(user.email),
      ]);
    return {
      exportedAt: new Date().toISOString(),
      user: { id: user.id, email: user.email },
      privacyPreferences,
      exportConsent,
      personalSessions,
      groups,
      pendingInvitations,
    };
  }

  async purgeExpiredForUser(userId: string, nowMs = Date.now()): Promise<PurgeResult> {
    const prefs = await this.getPrivacyPreferences(userId);
    const cutoffMs = nowMs - prefs.sessionRetentionDays * 86_400_000;
    const nowIso = new Date(nowMs).toISOString();

    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const deletedSess = await client.query(
        `DELETE FROM study_sessions
          WHERE user_id = $1
            AND end_ms < $2`,
        [userId, cutoffMs],
      );
      const prunedTok = await client.query(
        `DELETE FROM auth_tokens
          WHERE user_id = $1
            AND (revoked_at IS NOT NULL OR expires_at <= $2::timestamptz)`,
        [userId, nowIso],
      );
      await client.query('COMMIT');
      return {
        deletedSessions: deletedSess.rowCount ?? 0,
        prunedTokens: prunedTok.rowCount ?? 0,
      };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  async purgeExpiredRecords(nowMs = Date.now()): Promise<PurgeResult> {
    const nowIso = new Date(nowMs).toISOString();
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const deletedSess = await client.query(
        `DELETE FROM study_sessions s
          USING users u
          LEFT JOIN privacy_preferences p ON p.user_id = u.id
         WHERE s.user_id = u.id
           AND s.end_ms < ($1::bigint - COALESCE(p.session_retention_days, $2)::bigint * 86400000)`,
        [Math.floor(nowMs), DEFAULT_RETENTION_DAYS],
      );
      const prunedTok = await client.query(
        `DELETE FROM auth_tokens
          WHERE revoked_at IS NOT NULL
             OR expires_at <= $1::timestamptz`,
        [nowIso],
      );
      await client.query('COMMIT');
      return {
        deletedSessions: deletedSess.rowCount ?? 0,
        prunedTokens: prunedTok.rowCount ?? 0,
      };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  async deleteAccount(userId: string, passwordInput: unknown): Promise<void> {
    const password = typeof passwordInput === 'string' ? passwordInput : '';
    const res = await this.pool.query<{ id: string; email: string; password_hash: string }>(
      'SELECT id, email, password_hash FROM users WHERE id = $1',
      [userId],
    );
    const record = res.rows[0];
    const ok = await verifyPassword(password, record ? record.password_hash : DUMMY_PASSWORD_HASH);
    if (!record || !ok) {
      throw new PlannerError(401, 'Invalid password for account deletion');
    }

    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('DELETE FROM group_invitations WHERE invited_email = $1', [record.email]);
      await client.query('DELETE FROM users WHERE id = $1', [userId]);
      await client.query('COMMIT');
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
