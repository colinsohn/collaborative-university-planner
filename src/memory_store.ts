import { randomUUID } from 'node:crypto';
import {
  DUMMY_PASSWORD_HASH,
  generateSessionToken,
  hashPassword,
  hashSessionToken,
  normalizeEmail,
  validatePassword,
  verifyPassword,
} from './auth.ts';
import { Planner, PlannerError, type StudySession } from './planner.ts';
import {
  DEFAULT_TOKEN_TTL_MS,
  validateExpectedVersion,
  type AuthResult,
  type PlannerStore,
  type User,
} from './store.ts';

type UserRecord = User & { passwordHash: string };
type TokenRecord = { userId: string; expiresAtMs: number; revoked: boolean };

export class MemoryPlannerStore implements PlannerStore {
  readonly storageType = 'memory' as const;
  private readonly usersById = new Map<string, UserRecord>();
  private readonly usersByEmail = new Map<string, UserRecord>();
  private readonly tokensByHash = new Map<string, TokenRecord>();
  private readonly plannersByUser = new Map<string, Planner>();
  private readonly tokenTtlMs: number;

  constructor(options?: { tokenTtlMs?: number }) {
    this.tokenTtlMs = options?.tokenTtlMs ?? DEFAULT_TOKEN_TTL_MS;
  }

  async ping(): Promise<void> {
    return;
  }

  private plannerFor(userId: string): Planner {
    let planner = this.plannersByUser.get(userId);
    if (!planner) {
      planner = new Planner();
      this.plannersByUser.set(userId, planner);
    }
    return planner;
  }

  private issueToken(user: User): AuthResult {
    const token = generateSessionToken();
    const tokenHash = hashSessionToken(token);
    const expiresAtMs = Date.now() + this.tokenTtlMs;
    this.tokensByHash.set(tokenHash, { userId: user.id, expiresAtMs, revoked: false });
    return {
      user: { id: user.id, email: user.email },
      token,
      expiresAt: new Date(expiresAtMs).toISOString(),
    };
  }

  async register(emailInput: unknown, passwordInput: unknown): Promise<AuthResult> {
    const email = normalizeEmail(emailInput);
    const password = validatePassword(passwordInput);
    if (this.usersByEmail.has(email)) {
      throw new PlannerError(409, 'Email is already registered');
    }
    const passwordHash = await hashPassword(password);
    // Re-check after async scrypt in case of concurrent registrations for the same email.
    if (this.usersByEmail.has(email)) {
      throw new PlannerError(409, 'Email is already registered');
    }
    const user: UserRecord = { id: randomUUID(), email, passwordHash };
    this.usersById.set(user.id, user);
    this.usersByEmail.set(email, user);
    return this.issueToken(user);
  }

  async login(emailInput: unknown, passwordInput: unknown): Promise<AuthResult> {
    const email = normalizeEmail(emailInput);
    const password = typeof passwordInput === 'string' ? passwordInput : '';
    const record = this.usersByEmail.get(email);
    const ok = await verifyPassword(password, record ? record.passwordHash : DUMMY_PASSWORD_HASH);
    if (!record || !ok) {
      throw new PlannerError(401, 'Invalid email or password');
    }
    return this.issueToken(record);
  }

  async authenticate(rawToken: string): Promise<User | null> {
    const tokenHash = hashSessionToken(rawToken);
    const record = this.tokensByHash.get(tokenHash);
    if (!record || record.revoked || record.expiresAtMs <= Date.now()) {
      return null;
    }
    const user = this.usersById.get(record.userId);
    return user ? { id: user.id, email: user.email } : null;
  }

  async revokeToken(rawToken: string): Promise<void> {
    const tokenHash = hashSessionToken(rawToken);
    const record = this.tokensByHash.get(tokenHash);
    if (record) {
      record.revoked = true;
    }
  }

  async listSessions(userId: string): Promise<StudySession[]> {
    return this.plannerFor(userId).list();
  }

  async createSession(userId: string, input: unknown): Promise<StudySession> {
    return this.plannerFor(userId).create(input);
  }

  async updateSession(
    userId: string,
    id: string,
    expectedVersion: unknown,
    input: unknown,
  ): Promise<StudySession> {
    const version = validateExpectedVersion(expectedVersion);
    return this.plannerFor(userId).update(id, version, input);
  }

  async deleteSession(userId: string, id: string, expectedVersion: unknown): Promise<void> {
    const version = validateExpectedVersion(expectedVersion);
    this.plannerFor(userId).delete(id, version);
  }

  async close(): Promise<void> {
    return;
  }
}
