import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ApiError,
  PlannerApiClient,
  type CalendarExportConsent,
  type GroupInvitation,
  type HealthStatus,
  type PrivacyPreferences,
  type StudyGroup,
  type User,
  type UserDataExport,
} from './api.ts';
import {
  addDaysLocal,
  getSlotRangeMs,
  getWeekStartMs,
  type StudySession,
} from './calendar.ts';
import { AuthPanel, type AuthMode } from './components/AuthPanel.tsx';
import {
  CollaborationPanel,
  type ActiveCalendar,
} from './components/CollaborationPanel.tsx';
import { SessionEditorDialog, type EditorDraft } from './components/SessionEditorDialog.tsx';
import { WeekCalendarGrid, type CalendarViewMode } from './components/WeekCalendarGrid.tsx';
import {
  PlannerRealtimeClient,
  type RealtimeClientEvent,
  type RealtimeConnectionState,
  type WebSocketFactory,
} from './realtime.ts';

const TOKEN_STORAGE_KEY = 'cup_bearer_token';
const DEFAULT_CONSENT: CalendarExportConsent = {
  icalExportEnabled: false,
  includeGroupSessions: false,
  updatedAt: null,
};
const DEFAULT_PRIVACY: PrivacyPreferences = {
  sessionRetentionDays: 365,
  updatedAt: null,
};

function readStoredToken(): string | null {
  try {
    return globalThis.sessionStorage?.getItem(TOKEN_STORAGE_KEY) ?? null;
  } catch {
    return null;
  }
}

function writeStoredToken(token: string | null): void {
  try {
    if (!globalThis.sessionStorage) return;
    if (token) globalThis.sessionStorage.setItem(TOKEN_STORAGE_KEY, token);
    else globalThis.sessionStorage.removeItem(TOKEN_STORAGE_KEY);
  } catch {
    // Ignore storage quota or disabled storage errors; token still lives in React state.
  }
}

export interface AppProps {
  apiClient?: PlannerApiClient;
  initialNowMs?: number;
  initialToken?: string | null;
  wsFactory?: WebSocketFactory;
  onExportDownloaded?: (icsText: string) => void;
  onDataExportDownloaded?: (bundle: UserDataExport) => void;
}

export function App({
  apiClient,
  initialNowMs,
  initialToken,
  wsFactory,
  onExportDownloaded,
  onDataExportDownloaded,
}: AppProps) {
  const client = useMemo(() => apiClient ?? new PlannerApiClient(), [apiClient]);
  const [token, setToken] = useState<string | null>(() =>
    initialToken !== undefined ? initialToken : readStoredToken(),
  );
  const [user, setUser] = useState<User | null>(null);
  const [health, setHealth] = useState<HealthStatus | null>(null);
  const [sessions, setSessions] = useState<StudySession[]>([]);
  const [groups, setGroups] = useState<StudyGroup[]>([]);
  const [invitations, setInvitations] = useState<GroupInvitation[]>([]);
  const [activeCalendar, setActiveCalendar] = useState<ActiveCalendar>({ kind: 'personal' });
  const [exportConsent, setExportConsent] = useState<CalendarExportConsent>(DEFAULT_CONSENT);
  const [privacyPreferences, setPrivacyPreferences] =
    useState<PrivacyPreferences>(DEFAULT_PRIVACY);
  const [wsState, setWsState] = useState<RealtimeConnectionState>('offline');
  const [weekStartMs, setWeekStartMs] = useState<number>(() =>
    getWeekStartMs(initialNowMs ?? Date.now()),
  );
  const [viewMode, setViewMode] = useState<CalendarViewMode>('grid');
  const [draft, setDraft] = useState<EditorDraft | null>(null);
  const [announcement, setAnnouncement] = useState<string>('');
  const [bootstrapping, setBootstrapping] = useState<boolean>(token !== null);

  const activeCalendarRef = useRef<ActiveCalendar>(activeCalendar);
  activeCalendarRef.current = activeCalendar;

  useEffect(() => {
    let active = true;
    client
      .health()
      .then((h) => {
        if (active) setHealth(h);
      })
      .catch(() => {
        if (active) setHealth(null);
      });
    return () => {
      active = false;
    };
  }, [client]);

  const refreshActiveSessions = useCallback(
    async (activeToken: string, target: ActiveCalendar): Promise<StudySession[]> => {
      const list =
        target.kind === 'personal'
          ? await client.listSessions(activeToken)
          : await client.listGroupSessions(activeToken, target.groupId);
      setSessions(list);
      return list;
    },
    [client],
  );

  const refreshWorkspace = useCallback(
    async (activeToken: string, target: ActiveCalendar): Promise<void> => {
      const [groupList, inviteList, consent, privacy, sessionList] = await Promise.all([
        client.listGroups(activeToken),
        client.listPendingInvitations(activeToken),
        client.getExportConsent(activeToken),
        client.getPrivacyPreferences(activeToken),
        target.kind === 'personal'
          ? client.listSessions(activeToken)
          : client.listGroupSessions(activeToken, target.groupId),
      ]);
      setGroups(groupList);
      setInvitations(inviteList);
      setExportConsent(consent);
      setPrivacyPreferences(privacy);
      setSessions(sessionList);
    },
    [client],
  );

  useEffect(() => {
    if (!token) {
      setUser(null);
      setSessions([]);
      setGroups([]);
      setInvitations([]);
      setExportConsent(DEFAULT_CONSENT);
      setPrivacyPreferences(DEFAULT_PRIVACY);
      setActiveCalendar({ kind: 'personal' });
      setWsState('offline');
      setBootstrapping(false);
      return;
    }
    let active = true;
    setBootstrapping(true);
    Promise.all([
      client.me(token),
      client.listSessions(token),
      client.listGroups(token),
      client.listPendingInvitations(token),
      client.getExportConsent(token),
      client.getPrivacyPreferences(token),
    ])
      .then(([me, list, groupList, inviteList, consent, privacy]) => {
        if (!active) return;
        setUser(me);
        setSessions(list);
        setGroups(groupList);
        setInvitations(inviteList);
        setExportConsent(consent);
        setPrivacyPreferences(privacy);
      })
      .catch((err) => {
        if (!active) return;
        if (err instanceof ApiError && err.isUnauthorized) {
          writeStoredToken(null);
          setToken(null);
          setUser(null);
          setSessions([]);
          setAnnouncement('Session expired. Please sign in again.');
        }
      })
      .finally(() => {
        if (active) setBootstrapping(false);
      });
    return () => {
      active = false;
    };
  }, [client, token]);

  // Real-time WebSocket subscription with exponential backoff reconnect & authoritative REST resync.
  useEffect(() => {
    if (!token || !user) return;
    const rt = new PlannerRealtimeClient({
      apiClient: client,
      token,
      wsFactory,
      onStateChange: setWsState,
      onResync: () => {
        void refreshWorkspace(token, activeCalendarRef.current).catch(() => undefined);
      },
      onEvent: (ev: RealtimeClientEvent) => {
        const current = activeCalendarRef.current;
        if (ev.type.startsWith('personal.session.') && current.kind === 'personal') {
          void refreshActiveSessions(token, current).catch(() => undefined);
        } else if (
          ev.type.startsWith('group.session.') &&
          current.kind === 'group' &&
          ev.groupId === current.groupId
        ) {
          void refreshActiveSessions(token, current).catch(() => undefined);
          if (ev.actorUserId !== user.id) {
            setAnnouncement('A teammate updated the shared study group calendar.');
          }
        } else if (
          ev.type === 'group.invitation.created' ||
          ev.type === 'group.invitation.updated' ||
          ev.type === 'group.member.joined' ||
          ev.type === 'group.member.left'
        ) {
          void refreshWorkspace(token, current).catch(() => undefined);
          if (ev.type === 'group.invitation.created' && ev.actorUserId !== user.id) {
            setAnnouncement('You received a new study group invitation.');
          }
        }
      },
    });
    rt.start();
    return () => {
      rt.stop();
    };
  }, [client, token, user, wsFactory, refreshActiveSessions, refreshWorkspace]);

  useEffect(() => {
    if (!user || draft) return;
    function handleGlobalKeyDown(e: KeyboardEvent): void {
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        return;
      }
      if (e.metaKey || e.ctrlKey || e.altKey) return;

      if (e.key === 'n' || e.key === 'N') {
        e.preventDefault();
        const range = getSlotRangeMs(weekStartMs, 0, 9);
        setDraft({ mode: 'create', start: range.start, end: range.end });
      } else if (e.key === 't' || e.key === 'T') {
        e.preventDefault();
        setWeekStartMs(getWeekStartMs(initialNowMs ?? Date.now()));
        setAnnouncement('Jumped to current week.');
      } else if (e.key === '[') {
        e.preventDefault();
        setWeekStartMs((prev) => addDaysLocal(prev, -7));
      } else if (e.key === ']') {
        e.preventDefault();
        setWeekStartMs((prev) => addDaysLocal(prev, 7));
      }
    }
    window.addEventListener('keydown', handleGlobalKeyDown);
    return () => window.removeEventListener('keydown', handleGlobalKeyDown);
  }, [user, draft, weekStartMs, initialNowMs]);

  async function handleAuthSubmit(
    mode: AuthMode,
    email: string,
    password: string,
  ): Promise<void> {
    const res =
      mode === 'register'
        ? await client.register(email, password)
        : await client.login(email, password);
    writeStoredToken(res.token);
    setToken(res.token);
    setUser(res.user);
    setActiveCalendar({ kind: 'personal' });
    await refreshWorkspace(res.token, { kind: 'personal' });
    setAnnouncement(
      mode === 'register'
        ? `Account created for ${res.user.email}.`
        : `Signed in as ${res.user.email}.`,
    );
  }

  async function handleLogout(): Promise<void> {
    const activeToken = token;
    writeStoredToken(null);
    setToken(null);
    setUser(null);
    setSessions([]);
    setGroups([]);
    setInvitations([]);
    setExportConsent(DEFAULT_CONSENT);
    setActiveCalendar({ kind: 'personal' });
    setDraft(null);
    if (activeToken) {
      try {
        await client.logout(activeToken);
      } catch {
        // Token cleared locally even if server already expired it.
      }
    }
    setAnnouncement('Signed out and revoked authentication token.');
  }

  async function handleSelectCalendar(next: ActiveCalendar): Promise<void> {
    if (!token) return;
    setActiveCalendar(next);
    setDraft(null);
    await refreshActiveSessions(token, next);
    if (next.kind === 'personal') {
      setAnnouncement('Switched to Personal Calendar.');
    } else {
      const grp = groups.find((g) => g.id === next.groupId);
      setAnnouncement(`Switched to study group "${grp?.name ?? 'Group'}".`);
    }
  }

  async function handleCreateGroup(name: string): Promise<void> {
    if (!token) throw new ApiError(401, 'Authentication required');
    const created = await client.createGroup(token, name);
    const next: ActiveCalendar = { kind: 'group', groupId: created.id };
    setActiveCalendar(next);
    await refreshWorkspace(token, next);
    setAnnouncement(`Created study group "${created.name}".`);
  }

  async function handleInviteMember(groupId: string, email: string): Promise<void> {
    if (!token) throw new ApiError(401, 'Authentication required');
    await client.inviteToGroup(token, groupId, email);
    setAnnouncement(`Sent study group invitation to ${email}.`);
  }

  async function handleRespondInvitation(
    invitationId: string,
    decision: 'accept' | 'decline',
  ): Promise<void> {
    if (!token) throw new ApiError(401, 'Authentication required');
    const updated =
      decision === 'accept'
        ? await client.acceptInvitation(token, invitationId)
        : await client.declineInvitation(token, invitationId);
    const target: ActiveCalendar =
      decision === 'accept'
        ? { kind: 'group', groupId: updated.groupId }
        : activeCalendar;
    setActiveCalendar(target);
    await refreshWorkspace(token, target);
    setAnnouncement(
      decision === 'accept'
        ? `Joined study group "${updated.groupName}".`
        : `Declined invitation to "${updated.groupName}".`,
    );
  }

  async function handleUpdateExportConsent(input: {
    icalExportEnabled: boolean;
    includeGroupSessions: boolean;
  }): Promise<void> {
    if (!token) throw new ApiError(401, 'Authentication required');
    const updated = await client.setExportConsent(token, input);
    setExportConsent(updated);
    setAnnouncement(
      updated.icalExportEnabled
        ? 'Calendar .ics export consent enabled.'
        : 'Calendar .ics export consent revoked.',
    );
  }

  async function handleExportIcs(): Promise<void> {
    if (!token) throw new ApiError(401, 'Authentication required');
    const icsText = await client.downloadICalendar(token);
    if (onExportDownloaded) {
      onExportDownloaded(icsText);
    } else if (typeof Blob !== 'undefined' && typeof URL.createObjectURL === 'function') {
      const blob = new Blob([icsText], { type: 'text/calendar;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'study-planner.ics';
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    }
    setAnnouncement('Exported RFC 5545 .ics calendar file.');
  }

  async function handleUpdatePrivacyPreferences(sessionRetentionDays: number): Promise<void> {
    if (!token) throw new ApiError(401, 'Authentication required');
    const updated = await client.setPrivacyPreferences(token, { sessionRetentionDays });
    setPrivacyPreferences(updated);
    setAnnouncement(`Updated retention window to ${updated.sessionRetentionDays} days.`);
  }

  async function handleExportUserData(): Promise<void> {
    if (!token) throw new ApiError(401, 'Authentication required');
    const bundle = await client.exportUserData(token);
    if (onDataExportDownloaded) {
      onDataExportDownloaded(bundle);
    } else if (typeof Blob !== 'undefined' && typeof URL.createObjectURL === 'function') {
      const blob = new Blob([JSON.stringify(bundle, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'study-planner-data.json';
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    }
    setAnnouncement('Downloaded personal data export (JSON).');
  }

  async function handleDeleteAccount(password: string): Promise<void> {
    if (!token) throw new ApiError(401, 'Authentication required');
    await client.deleteAccount(token, password);
    writeStoredToken(null);
    setToken(null);
    setUser(null);
    setSessions([]);
    setGroups([]);
    setInvitations([]);
    setExportConsent(DEFAULT_CONSENT);
    setPrivacyPreferences(DEFAULT_PRIVACY);
    setActiveCalendar({ kind: 'personal' });
    setDraft(null);
    setAnnouncement('Account permanently deleted.');
  }

  async function handleCreateSession(input: {
    title: string;
    start: number;
    end: number;
  }): Promise<void> {
    if (!token) throw new ApiError(401, 'Authentication required');
    const created =
      activeCalendar.kind === 'personal'
        ? await client.createSession(token, input)
        : await client.createGroupSession(token, activeCalendar.groupId, input);
    await refreshActiveSessions(token, activeCalendar);
    setAnnouncement(`Created study session "${created.title}".`);
  }

  async function handleUpdateSession(
    id: string,
    input: { title: string; start: number; end: number; version: number },
  ): Promise<void> {
    if (!token) throw new ApiError(401, 'Authentication required');
    const updated =
      activeCalendar.kind === 'personal'
        ? await client.updateSession(token, id, input)
        : await client.updateGroupSession(token, activeCalendar.groupId, id, input);
    await refreshActiveSessions(token, activeCalendar);
    setAnnouncement(`Updated "${updated.title}" to version ${updated.version}.`);
  }

  async function handleDeleteSession(id: string, version: number): Promise<void> {
    if (!token) throw new ApiError(401, 'Authentication required');
    if (activeCalendar.kind === 'personal') {
      await client.deleteSession(token, id, version);
    } else {
      await client.deleteGroupSession(token, activeCalendar.groupId, id, version);
    }
    await refreshActiveSessions(token, activeCalendar);
    setAnnouncement('Deleted study session.');
  }

  const activeGroupName =
    activeCalendar.kind === 'group'
      ? groups.find((g) => g.id === activeCalendar.groupId)?.name ?? 'Study Group'
      : null;

  return (
    <div className="app-shell">
      <header className="app-header">
        <div className="brand-group">
          <h1 className="brand-title">Collaborative University Planner</h1>
          {health && (
            <span className="badge badge-ok" aria-label="Storage backend status">
              {health.storage}
            </span>
          )}
          {user && (
            <span
              className={`badge ${wsState === 'connected' ? 'badge-ok' : ''}`}
              aria-label="Realtime sync status"
            >
              {wsState === 'connected'
                ? 'Live sync'
                : wsState === 'reconnecting'
                  ? 'Reconnecting…'
                  : 'Sync offline'}
            </span>
          )}
        </div>
        {user && (
          <div className="header-controls">
            <span className="user-email">{user.email}</span>
            <button type="button" className="btn" onClick={handleLogout}>
              Sign Out
            </button>
          </div>
        )}
      </header>

      <main id="main-content" className="main-container">
        <div role="status" aria-live="polite" className={announcement ? 'status-banner' : 'sr-only'}>
          {announcement}
        </div>

        {bootstrapping ? (
          <p className="field-hint">Restoring authenticated session…</p>
        ) : !user ? (
          <AuthPanel onSubmit={handleAuthSubmit} />
        ) : (
          <div className="workspace-layout">
            <CollaborationPanel
              groups={groups}
              invitations={invitations}
              activeCalendar={activeCalendar}
              exportConsent={exportConsent}
              privacyPreferences={privacyPreferences}
              onSelectCalendar={(next) => void handleSelectCalendar(next)}
              onCreateGroup={handleCreateGroup}
              onInviteMember={handleInviteMember}
              onRespondInvitation={handleRespondInvitation}
              onUpdateExportConsent={handleUpdateExportConsent}
              onExportIcs={handleExportIcs}
              onUpdatePrivacyPreferences={handleUpdatePrivacyPreferences}
              onExportUserData={handleExportUserData}
              onDeleteAccount={handleDeleteAccount}
            />
            <div className="calendar-main">
              {activeGroupName && (
                <div className="active-scope-bar">
                  <strong>Shared Group Calendar:</strong> {activeGroupName}
                </div>
              )}
              <WeekCalendarGrid
                weekStartMs={weekStartMs}
                sessions={sessions}
                viewMode={viewMode}
                onViewModeChange={setViewMode}
                onPrevWeek={() => setWeekStartMs((prev) => addDaysLocal(prev, -7))}
                onToday={() => setWeekStartMs(getWeekStartMs(initialNowMs ?? Date.now()))}
                onNextWeek={() => setWeekStartMs((prev) => addDaysLocal(prev, 7))}
                onCreateAtSlot={(start, end) => setDraft({ mode: 'create', start, end })}
                onEditSession={(session) => setDraft({ mode: 'edit', session })}
              />
            </div>
          </div>
        )}
      </main>

      {draft && token && (
        <SessionEditorDialog
          draft={draft}
          existingSessions={sessions}
          onClose={() => setDraft(null)}
          onCreate={handleCreateSession}
          onUpdate={handleUpdateSession}
          onDelete={handleDeleteSession}
          onReloadSessions={() => refreshActiveSessions(token, activeCalendar)}
        />
      )}
    </div>
  );
}
