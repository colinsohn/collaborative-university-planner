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
  validateExportConsentInput,
  validateGroupName,
  type AuthResult,
  type CalendarExportConsent,
  type GroupInvitation,
  type GroupMember,
  type GroupRole,
  type GroupSession,
  type InvitationStatus,
  type PlannerStore,
  type StudyGroup,
  type User,
} from './store.ts';

type UserRecord = User & { passwordHash: string };
type TokenRecord = { userId: string; expiresAtMs: number; revoked: boolean };

type GroupRecord = {
  id: string;
  name: string;
  ownerUserId: string;
  createdAt: string;
  members: Map<string, { role: GroupRole; joinedAt: string }>;
  planner: Planner;
  createdByBySessionId: Map<string, string>;
};

type InvitationRecord = {
  id: string;
  groupId: string;
  invitedEmail: string;
  invitedByUserId: string;
  status: InvitationStatus;
  createdAt: string;
  respondedAt: string | null;
};

export class MemoryPlannerStore implements PlannerStore {
  readonly storageType = 'memory' as const;
  private readonly usersById = new Map<string, UserRecord>();
  private readonly usersByEmail = new Map<string, UserRecord>();
  private readonly tokensByHash = new Map<string, TokenRecord>();
  private readonly plannersByUser = new Map<string, Planner>();
  private readonly groups = new Map<string, GroupRecord>();
  private readonly invitations = new Map<string, InvitationRecord>();
  private readonly exportConsents = new Map<string, CalendarExportConsent>();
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

  private toStudyGroup(group: GroupRecord, callerUserId: string): StudyGroup {
    const membership = group.members.get(callerUserId);
    if (!membership) {
      throw new PlannerError(404, 'Study group not found');
    }
    const members: GroupMember[] = [];
    for (const [uid, info] of group.members.entries()) {
      const user = this.usersById.get(uid);
      if (!user) continue;
      members.push({
        userId: uid,
        email: user.email,
        role: info.role,
        joinedAt: info.joinedAt,
      });
    }
    members.sort((a, b) => a.joinedAt.localeCompare(b.joinedAt) || a.email.localeCompare(b.email));
    return {
      id: group.id,
      name: group.name,
      ownerUserId: group.ownerUserId,
      role: membership.role,
      createdAt: group.createdAt,
      members,
    };
  }

  private toInvitation(inv: InvitationRecord): GroupInvitation {
    const group = this.groups.get(inv.groupId);
    const inviter = this.usersById.get(inv.invitedByUserId);
    return {
      id: inv.id,
      groupId: inv.groupId,
      groupName: group?.name ?? 'Unknown group',
      invitedEmail: inv.invitedEmail,
      invitedByEmail: inviter?.email ?? 'unknown',
      status: inv.status,
      createdAt: inv.createdAt,
      respondedAt: inv.respondedAt,
    };
  }

  private requireMember(groupId: string, userId: string): GroupRecord {
    const group = this.groups.get(groupId);
    if (!group || !group.members.has(userId)) {
      throw new PlannerError(404, 'Study group not found');
    }
    return group;
  }

  private requireOwner(groupId: string, userId: string): GroupRecord {
    const group = this.requireMember(groupId, userId);
    if (group.members.get(userId)?.role !== 'owner') {
      throw new PlannerError(403, 'Only group owners can manage invitations');
    }
    return group;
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

  async findUserByEmail(emailInput: string): Promise<User | null> {
    const user = this.usersByEmail.get(emailInput.trim().toLowerCase());
    return user ? { id: user.id, email: user.email } : null;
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

  async createGroup(userId: string, nameInput: unknown): Promise<StudyGroup> {
    const name = validateGroupName(nameInput);
    const now = new Date().toISOString();
    const id = randomUUID();
    const group: GroupRecord = {
      id,
      name,
      ownerUserId: userId,
      createdAt: now,
      members: new Map([[userId, { role: 'owner', joinedAt: now }]]),
      planner: new Planner(),
      createdByBySessionId: new Map(),
    };
    this.groups.set(id, group);
    return this.toStudyGroup(group, userId);
  }

  async listGroups(userId: string): Promise<StudyGroup[]> {
    const result: StudyGroup[] = [];
    for (const group of this.groups.values()) {
      if (group.members.has(userId)) {
        result.push(this.toStudyGroup(group, userId));
      }
    }
    return result.sort(
      (a, b) => a.createdAt.localeCompare(b.createdAt) || a.name.localeCompare(b.name),
    );
  }

  async getGroupMemberIds(groupId: string): Promise<string[]> {
    const group = this.groups.get(groupId);
    return group ? [...group.members.keys()] : [];
  }

  async inviteToGroup(
    ownerUserId: string,
    groupId: string,
    invitedEmailInput: unknown,
  ): Promise<GroupInvitation> {
    const group = this.requireOwner(groupId, ownerUserId);
    const invitedEmail = normalizeEmail(invitedEmailInput);
    const existingUser = this.usersByEmail.get(invitedEmail);
    if (existingUser && group.members.has(existingUser.id)) {
      throw new PlannerError(409, 'User is already a member of this study group');
    }
    for (const inv of this.invitations.values()) {
      if (inv.groupId === groupId && inv.invitedEmail === invitedEmail && inv.status === 'pending') {
        throw new PlannerError(409, 'A pending invitation already exists for this email');
      }
    }
    const rec: InvitationRecord = {
      id: randomUUID(),
      groupId,
      invitedEmail,
      invitedByUserId: ownerUserId,
      status: 'pending',
      createdAt: new Date().toISOString(),
      respondedAt: null,
    };
    this.invitations.set(rec.id, rec);
    return this.toInvitation(rec);
  }

  async listPendingInvitations(userEmail: string): Promise<GroupInvitation[]> {
    const normalized = userEmail.trim().toLowerCase();
    const out: GroupInvitation[] = [];
    for (const inv of this.invitations.values()) {
      if (inv.invitedEmail === normalized && inv.status === 'pending') {
        out.push(this.toInvitation(inv));
      }
    }
    return out.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  }

  async respondToInvitation(
    user: User,
    invitationId: string,
    decision: 'accept' | 'decline',
  ): Promise<GroupInvitation> {
    const inv = this.invitations.get(invitationId);
    if (!inv || inv.invitedEmail !== user.email.toLowerCase()) {
      throw new PlannerError(404, 'Invitation not found');
    }
    if (inv.status !== 'pending') {
      throw new PlannerError(409, 'Invitation has already been processed');
    }
    const group = this.groups.get(inv.groupId);
    if (!group) {
      throw new PlannerError(404, 'Study group not found');
    }
    const now = new Date().toISOString();
    inv.status = decision === 'accept' ? 'accepted' : 'declined';
    inv.respondedAt = now;
    if (decision === 'accept' && !group.members.has(user.id)) {
      group.members.set(user.id, { role: 'member', joinedAt: now });
    }
    return this.toInvitation(inv);
  }

  async revokeInvitation(ownerUserId: string, groupId: string, invitationId: string): Promise<void> {
    this.requireOwner(groupId, ownerUserId);
    const inv = this.invitations.get(invitationId);
    if (!inv || inv.groupId !== groupId) {
      throw new PlannerError(404, 'Invitation not found');
    }
    if (inv.status !== 'pending') {
      throw new PlannerError(409, 'Only pending invitations can be revoked');
    }
    inv.status = 'revoked';
    inv.respondedAt = new Date().toISOString();
  }

  async leaveGroup(userId: string, groupId: string): Promise<void> {
    const group = this.requireMember(groupId, userId);
    if (group.members.get(userId)?.role === 'owner') {
      throw new PlannerError(400, 'Group owner cannot leave their own study group');
    }
    group.members.delete(userId);
  }

  async listGroupSessions(userId: string, groupId: string): Promise<GroupSession[]> {
    const group = this.requireMember(groupId, userId);
    return group.planner.list().map((s) => ({
      ...s,
      groupId,
      createdByUserId: group.createdByBySessionId.get(s.id) ?? group.ownerUserId,
    }));
  }

  async createGroupSession(
    userId: string,
    groupId: string,
    input: unknown,
  ): Promise<GroupSession> {
    const group = this.requireMember(groupId, userId);
    const created = group.planner.create(input);
    group.createdByBySessionId.set(created.id, userId);
    return { ...created, groupId, createdByUserId: userId };
  }

  async updateGroupSession(
    userId: string,
    groupId: string,
    sessionId: string,
    expectedVersion: unknown,
    input: unknown,
  ): Promise<GroupSession> {
    const group = this.requireMember(groupId, userId);
    const version = validateExpectedVersion(expectedVersion);
    const updated = group.planner.update(sessionId, version, input);
    return {
      ...updated,
      groupId,
      createdByUserId: group.createdByBySessionId.get(sessionId) ?? group.ownerUserId,
    };
  }

  async deleteGroupSession(
    userId: string,
    groupId: string,
    sessionId: string,
    expectedVersion: unknown,
  ): Promise<void> {
    const group = this.requireMember(groupId, userId);
    const version = validateExpectedVersion(expectedVersion);
    group.planner.delete(sessionId, version);
    group.createdByBySessionId.delete(sessionId);
  }

  async getExportConsent(userId: string): Promise<CalendarExportConsent> {
    const rec = this.exportConsents.get(userId);
    if (!rec) {
      return { icalExportEnabled: false, includeGroupSessions: false, updatedAt: null };
    }
    return { ...rec };
  }

  async setExportConsent(userId: string, input: unknown): Promise<CalendarExportConsent> {
    const parsed = validateExportConsentInput(input);
    const updated: CalendarExportConsent = {
      icalExportEnabled: parsed.icalExportEnabled,
      includeGroupSessions: parsed.includeGroupSessions,
      updatedAt: new Date().toISOString(),
    };
    this.exportConsents.set(userId, updated);
    return { ...updated };
  }

  async close(): Promise<void> {
    return;
  }
}
