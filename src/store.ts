import { PlannerError, type SessionInput, type StudySession } from './planner.ts';

export type User = {
  id: string;
  email: string;
};

export type AuthResult = {
  user: User;
  token: string;
  expiresAt: string;
};

export const DEFAULT_TOKEN_TTL_MS = 24 * 60 * 60 * 1000;

export function validateSessionInput(input: unknown): SessionInput {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new PlannerError(400, 'Expected session object');
  }
  const { title, start, end } = input as Partial<SessionInput>;
  if (
    typeof title !== 'string' ||
    !title.trim() ||
    title.trim().length > 120 ||
    typeof start !== 'number' ||
    typeof end !== 'number' ||
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    start < 0 ||
    end <= start
  ) {
    throw new PlannerError(400, 'Title and valid epoch-millisecond interval required');
  }
  return { title: title.trim(), start, end };
}

export function validateExpectedVersion(version: unknown): number {
  if (typeof version !== 'number' || !Number.isSafeInteger(version) || version < 1) {
    throw new PlannerError(400, 'Valid positive integer version required');
  }
  return version;
}

export interface PlannerStore {
  readonly storageType: 'memory' | 'postgres';
  ping(): Promise<void>;
  register(email: unknown, password: unknown): Promise<AuthResult>;
  login(email: unknown, password: unknown): Promise<AuthResult>;
  authenticate(rawToken: string): Promise<User | null>;
  revokeToken(rawToken: string): Promise<void>;
  listSessions(userId: string): Promise<StudySession[]>;
  createSession(userId: string, input: unknown): Promise<StudySession>;
  updateSession(
    userId: string,
    id: string,
    expectedVersion: unknown,
    input: unknown,
  ): Promise<StudySession>;
  deleteSession(userId: string, id: string, expectedVersion: unknown): Promise<void>;
  close(): Promise<void>;
}
