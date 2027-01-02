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

export type GroupRole = 'owner' | 'member';

export type GroupMember = {
  userId: string;
  email: string;
  role: GroupRole;
  joinedAt: string;
};

export type StudyGroup = {
  id: string;
  name: string;
  ownerUserId: string;
  role: GroupRole;
  createdAt: string;
  members: GroupMember[];
};

export type InvitationStatus = 'pending' | 'accepted' | 'declined' | 'revoked';

export type GroupInvitation = {
  id: string;
  groupId: string;
  groupName: string;
  invitedEmail: string;
  invitedByEmail: string;
  status: InvitationStatus;
  createdAt: string;
  respondedAt: string | null;
};

export type GroupSession = StudySession & {
  groupId: string;
  createdByUserId: string;
};

export type CalendarExportConsent = {
  icalExportEnabled: boolean;
  includeGroupSessions: boolean;
  updatedAt: string | null;
};

export type PrivacyPreferences = {
  sessionRetentionDays: number;
  updatedAt: string | null;
};

export type UserDataExport = {
  exportedAt: string;
  user: User;
  privacyPreferences: PrivacyPreferences;
  exportConsent: CalendarExportConsent;
  personalSessions: StudySession[];
  groups: StudyGroup[];
  pendingInvitations: GroupInvitation[];
};

export type PurgeResult = {
  deletedSessions: number;
  prunedTokens: number;
};

export const DEFAULT_TOKEN_TTL_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_RETENTION_DAYS = 365;
export const MIN_RETENTION_DAYS = 7;
export const MAX_RETENTION_DAYS = 1095;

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

export function validateGroupName(name: unknown): string {
  if (typeof name !== 'string' || !name.trim() || name.trim().length > 120) {
    throw new PlannerError(400, 'Group name must be 1 to 120 characters');
  }
  return name.trim();
}

export function validateExpectedVersion(version: unknown): number {
  if (typeof version !== 'number' || !Number.isSafeInteger(version) || version < 1) {
    throw new PlannerError(400, 'Valid positive integer version required');
  }
  return version;
}

export function validateExportConsentInput(input: unknown): {
  icalExportEnabled: boolean;
  includeGroupSessions: boolean;
} {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new PlannerError(400, 'Expected export consent object');
  }
  const { icalExportEnabled, includeGroupSessions } = input as Record<string, unknown>;
  if (typeof icalExportEnabled !== 'boolean') {
    throw new PlannerError(400, 'icalExportEnabled boolean is required');
  }
  if (includeGroupSessions !== undefined && typeof includeGroupSessions !== 'boolean') {
    throw new PlannerError(400, 'includeGroupSessions must be a boolean');
  }
  return {
    icalExportEnabled,
    includeGroupSessions: icalExportEnabled ? Boolean(includeGroupSessions) : false,
  };
}

export function validatePrivacyPreferencesInput(input: unknown): {
  sessionRetentionDays: number;
} {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new PlannerError(400, 'Expected privacy preferences object');
  }
  const { sessionRetentionDays } = input as Record<string, unknown>;
  if (
    typeof sessionRetentionDays !== 'number' ||
    !Number.isSafeInteger(sessionRetentionDays) ||
    sessionRetentionDays < MIN_RETENTION_DAYS ||
    sessionRetentionDays > MAX_RETENTION_DAYS
  ) {
    throw new PlannerError(
      400,
      `sessionRetentionDays must be an integer between ${MIN_RETENTION_DAYS} and ${MAX_RETENTION_DAYS}`,
    );
  }
  return { sessionRetentionDays };
}

export interface PlannerStore {
  readonly storageType: 'memory' | 'postgres';
  ping(): Promise<void>;
  register(email: unknown, password: unknown): Promise<AuthResult>;
  login(email: unknown, password: unknown): Promise<AuthResult>;
  authenticate(rawToken: string): Promise<User | null>;
  revokeToken(rawToken: string): Promise<void>;
  findUserByEmail(email: string): Promise<User | null>;

  // Personal study sessions
  listSessions(userId: string): Promise<StudySession[]>;
  createSession(userId: string, input: unknown): Promise<StudySession>;
  updateSession(
    userId: string,
    id: string,
    expectedVersion: unknown,
    input: unknown,
  ): Promise<StudySession>;
  deleteSession(userId: string, id: string, expectedVersion: unknown): Promise<void>;

  // Study groups, membership & invitations
  createGroup(userId: string, name: unknown): Promise<StudyGroup>;
  listGroups(userId: string): Promise<StudyGroup[]>;
  getGroupMemberIds(groupId: string): Promise<string[]>;
  inviteToGroup(ownerUserId: string, groupId: string, invitedEmail: unknown): Promise<GroupInvitation>;
  listPendingInvitations(userEmail: string): Promise<GroupInvitation[]>;
  respondToInvitation(
    user: User,
    invitationId: string,
    decision: 'accept' | 'decline',
  ): Promise<GroupInvitation>;
  revokeInvitation(ownerUserId: string, groupId: string, invitationId: string): Promise<void>;
  leaveGroup(userId: string, groupId: string): Promise<void>;

  // Shared study-group sessions (half-open non-overlapping per group + optimistic versioned)
  listGroupSessions(userId: string, groupId: string): Promise<GroupSession[]>;
  createGroupSession(userId: string, groupId: string, input: unknown): Promise<GroupSession>;
  updateGroupSession(
    userId: string,
    groupId: string,
    sessionId: string,
    expectedVersion: unknown,
    input: unknown,
  ): Promise<GroupSession>;
  deleteGroupSession(
    userId: string,
    groupId: string,
    sessionId: string,
    expectedVersion: unknown,
  ): Promise<void>;

  // Consent-gated calendar export
  getExportConsent(userId: string): Promise<CalendarExportConsent>;
  setExportConsent(userId: string, input: unknown): Promise<CalendarExportConsent>;

  // Privacy, data portability, retention hygiene & self-service account erasure
  getPrivacyPreferences(userId: string): Promise<PrivacyPreferences>;
  setPrivacyPreferences(userId: string, input: unknown): Promise<PrivacyPreferences>;
  exportUserData(user: User): Promise<UserDataExport>;
  purgeExpiredForUser(userId: string, nowMs?: number): Promise<PurgeResult>;
  purgeExpiredRecords(nowMs?: number): Promise<PurgeResult>;
  deleteAccount(userId: string, passwordInput: unknown): Promise<void>;

  close(): Promise<void>;
}
