import type { StudySession } from './calendar.ts';

export type User = {
  id: string;
  email: string;
};

export type AuthResult = {
  user: User;
  token: string;
  expiresAt: string;
};

export type HealthStatus = {
  status: string;
  storage: 'memory' | 'postgres';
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

export type GroupInvitation = {
  id: string;
  groupId: string;
  groupName: string;
  invitedEmail: string;
  invitedByEmail: string;
  status: 'pending' | 'accepted' | 'declined' | 'revoked';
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

export type WsTicketResponse = {
  ticket: string;
  expiresAt: string;
};

export class ApiError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
  }

  get isUnauthorized(): boolean {
    return this.status === 401;
  }

  get isConflict(): boolean {
    return this.status === 409;
  }

  get isStaleVersion(): boolean {
    return this.status === 409 && /stale version/i.test(this.message);
  }

  get isRateLimited(): boolean {
    return this.status === 429;
  }
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export class PlannerApiClient {
  private readonly baseUrl: string;
  private readonly fetchImpl: FetchLike;

  constructor(options?: { baseUrl?: string; fetchImpl?: FetchLike }) {
    this.baseUrl = (options?.baseUrl ?? '').replace(/\/+$/, '');
    this.fetchImpl = options?.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
  }

  getBaseUrl(): string {
    return this.baseUrl;
  }

  private async request<T>(
    method: string,
    path: string,
    options?: { token?: string; body?: unknown },
  ): Promise<T> {
    const headers: Record<string, string> = {};
    if (options?.token) {
      headers.Authorization = `Bearer ${options.token}`;
    }
    let bodyStr: string | undefined;
    if (options?.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      bodyStr = JSON.stringify(options.body);
    }

    const res = await this.fetchImpl(`${this.baseUrl}${path}`, {
      method,
      headers,
      body: bodyStr,
    });

    if (res.status === 204) {
      return undefined as T;
    }

    let parsed: unknown = null;
    try {
      parsed = await res.json();
    } catch {
      parsed = null;
    }

    if (!res.ok) {
      const msg =
        parsed &&
        typeof parsed === 'object' &&
        'error' in parsed &&
        typeof (parsed as { error: unknown }).error === 'string'
          ? (parsed as { error: string }).error
          : `Request failed with status ${res.status}`;
      throw new ApiError(res.status, msg);
    }

    return parsed as T;
  }

  health(): Promise<HealthStatus> {
    return this.request<HealthStatus>('GET', '/health');
  }

  register(email: string, password: string): Promise<AuthResult> {
    return this.request<AuthResult>('POST', '/auth/register', { body: { email, password } });
  }

  login(email: string, password: string): Promise<AuthResult> {
    return this.request<AuthResult>('POST', '/auth/login', { body: { email, password } });
  }

  me(token: string): Promise<User> {
    return this.request<User>('GET', '/auth/me', { token });
  }

  logout(token: string): Promise<void> {
    return this.request<void>('POST', '/auth/logout', { token });
  }

  createWsTicket(token: string): Promise<WsTicketResponse> {
    return this.request<WsTicketResponse>('POST', '/ws/ticket', { token });
  }

  // Personal sessions
  listSessions(token: string): Promise<StudySession[]> {
    return this.request<StudySession[]>('GET', '/sessions', { token });
  }

  createSession(
    token: string,
    input: { title: string; start: number; end: number },
  ): Promise<StudySession> {
    return this.request<StudySession>('POST', '/sessions', { token, body: input });
  }

  updateSession(
    token: string,
    id: string,
    input: { title: string; start: number; end: number; version: number },
  ): Promise<StudySession> {
    return this.request<StudySession>('PUT', `/sessions/${encodeURIComponent(id)}`, {
      token,
      body: input,
    });
  }

  deleteSession(token: string, id: string, version: number): Promise<void> {
    return this.request<void>('DELETE', `/sessions/${encodeURIComponent(id)}`, {
      token,
      body: { version },
    });
  }

  // Study groups & invitations
  listGroups(token: string): Promise<StudyGroup[]> {
    return this.request<StudyGroup[]>('GET', '/groups', { token });
  }

  createGroup(token: string, name: string): Promise<StudyGroup> {
    return this.request<StudyGroup>('POST', '/groups', { token, body: { name } });
  }

  inviteToGroup(token: string, groupId: string, email: string): Promise<GroupInvitation> {
    return this.request<GroupInvitation>(
      'POST',
      `/groups/${encodeURIComponent(groupId)}/invitations`,
      { token, body: { email } },
    );
  }

  leaveGroup(token: string, groupId: string): Promise<void> {
    return this.request<void>('POST', `/groups/${encodeURIComponent(groupId)}/leave`, { token });
  }

  listPendingInvitations(token: string): Promise<GroupInvitation[]> {
    return this.request<GroupInvitation[]>('GET', '/invitations', { token });
  }

  acceptInvitation(token: string, invitationId: string): Promise<GroupInvitation> {
    return this.request<GroupInvitation>(
      'POST',
      `/invitations/${encodeURIComponent(invitationId)}/accept`,
      { token },
    );
  }

  declineInvitation(token: string, invitationId: string): Promise<GroupInvitation> {
    return this.request<GroupInvitation>(
      'POST',
      `/invitations/${encodeURIComponent(invitationId)}/decline`,
      { token },
    );
  }

  // Shared group sessions
  listGroupSessions(token: string, groupId: string): Promise<GroupSession[]> {
    return this.request<GroupSession[]>(
      'GET',
      `/groups/${encodeURIComponent(groupId)}/sessions`,
      { token },
    );
  }

  createGroupSession(
    token: string,
    groupId: string,
    input: { title: string; start: number; end: number },
  ): Promise<GroupSession> {
    return this.request<GroupSession>(
      'POST',
      `/groups/${encodeURIComponent(groupId)}/sessions`,
      { token, body: input },
    );
  }

  updateGroupSession(
    token: string,
    groupId: string,
    sessionId: string,
    input: { title: string; start: number; end: number; version: number },
  ): Promise<GroupSession> {
    return this.request<GroupSession>(
      'PUT',
      `/groups/${encodeURIComponent(groupId)}/sessions/${encodeURIComponent(sessionId)}`,
      { token, body: input },
    );
  }

  deleteGroupSession(
    token: string,
    groupId: string,
    sessionId: string,
    version: number,
  ): Promise<void> {
    return this.request<void>(
      'DELETE',
      `/groups/${encodeURIComponent(groupId)}/sessions/${encodeURIComponent(sessionId)}`,
      { token, body: { version } },
    );
  }

  // Consent-gated calendar export
  getExportConsent(token: string): Promise<CalendarExportConsent> {
    return this.request<CalendarExportConsent>('GET', '/export/consent', { token });
  }

  setExportConsent(
    token: string,
    input: { icalExportEnabled: boolean; includeGroupSessions: boolean },
  ): Promise<CalendarExportConsent> {
    return this.request<CalendarExportConsent>('PUT', '/export/consent', {
      token,
      body: input,
    });
  }

  async downloadICalendar(token: string): Promise<string> {
    const res = await this.fetchImpl(`${this.baseUrl}/export/calendar.ics`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!res.ok) {
      let msg = `Export failed with status ${res.status}`;
      try {
        const parsed = (await res.json()) as { error?: string };
        if (parsed && typeof parsed.error === 'string') msg = parsed.error;
      } catch {
        // Ignore parse failures on non-JSON errors.
      }
      throw new ApiError(res.status, msg);
    }
    return res.text();
  }

  // Privacy, data portability, retention hygiene & self-service account erasure
  getPrivacyPreferences(token: string): Promise<PrivacyPreferences> {
    return this.request<PrivacyPreferences>('GET', '/privacy/preferences', { token });
  }

  setPrivacyPreferences(
    token: string,
    input: { sessionRetentionDays: number },
  ): Promise<PrivacyPreferences> {
    return this.request<PrivacyPreferences>('PUT', '/privacy/preferences', {
      token,
      body: input,
    });
  }

  exportUserData(token: string): Promise<UserDataExport> {
    return this.request<UserDataExport>('GET', '/privacy/data-export', { token });
  }

  purgeExpired(token: string): Promise<PurgeResult> {
    return this.request<PurgeResult>('POST', '/privacy/purge-expired', { token });
  }

  deleteAccount(token: string, password: string): Promise<void> {
    return this.request<void>('DELETE', '/account', { token, body: { password } });
  }
}
