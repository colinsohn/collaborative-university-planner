import { useCallback, useEffect, useMemo, useState } from 'react';
import { ApiError, PlannerApiClient, type HealthStatus, type User } from './api.ts';
import {
  addDaysLocal,
  getSlotRangeMs,
  getWeekStartMs,
  type StudySession,
} from './calendar.ts';
import { AuthPanel, type AuthMode } from './components/AuthPanel.tsx';
import { SessionEditorDialog, type EditorDraft } from './components/SessionEditorDialog.tsx';
import { WeekCalendarGrid, type CalendarViewMode } from './components/WeekCalendarGrid.tsx';

const TOKEN_STORAGE_KEY = 'cup_bearer_token';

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
}

export function App({ apiClient, initialNowMs, initialToken }: AppProps) {
  const client = useMemo(() => apiClient ?? new PlannerApiClient(), [apiClient]);
  const [token, setToken] = useState<string | null>(() =>
    initialToken !== undefined ? initialToken : readStoredToken(),
  );
  const [user, setUser] = useState<User | null>(null);
  const [health, setHealth] = useState<HealthStatus | null>(null);
  const [sessions, setSessions] = useState<StudySession[]>([]);
  const [weekStartMs, setWeekStartMs] = useState<number>(() =>
    getWeekStartMs(initialNowMs ?? Date.now()),
  );
  const [viewMode, setViewMode] = useState<CalendarViewMode>('grid');
  const [draft, setDraft] = useState<EditorDraft | null>(null);
  const [announcement, setAnnouncement] = useState<string>('');
  const [bootstrapping, setBootstrapping] = useState<boolean>(token !== null);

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

  const refreshSessions = useCallback(
    async (activeToken: string): Promise<StudySession[]> => {
      const list = await client.listSessions(activeToken);
      setSessions(list);
      return list;
    },
    [client],
  );

  useEffect(() => {
    if (!token) {
      setUser(null);
      setSessions([]);
      setBootstrapping(false);
      return;
    }
    let active = true;
    setBootstrapping(true);
    Promise.all([client.me(token), client.listSessions(token)])
      .then(([me, list]) => {
        if (!active) return;
        setUser(me);
        setSessions(list);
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
    const list = await client.listSessions(res.token);
    setSessions(list);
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

  async function handleCreateSession(input: {
    title: string;
    start: number;
    end: number;
  }): Promise<void> {
    if (!token) throw new ApiError(401, 'Authentication required');
    const created = await client.createSession(token, input);
    await refreshSessions(token);
    setAnnouncement(`Created study session "${created.title}".`);
  }

  async function handleUpdateSession(
    id: string,
    input: { title: string; start: number; end: number; version: number },
  ): Promise<void> {
    if (!token) throw new ApiError(401, 'Authentication required');
    const updated = await client.updateSession(token, id, input);
    await refreshSessions(token);
    setAnnouncement(`Updated "${updated.title}" to version ${updated.version}.`);
  }

  async function handleDeleteSession(id: string, version: number): Promise<void> {
    if (!token) throw new ApiError(401, 'Authentication required');
    await client.deleteSession(token, id, version);
    await refreshSessions(token);
    setAnnouncement('Deleted study session.');
  }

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
          onReloadSessions={() => refreshSessions(token)}
        />
      )}
    </div>
  );
}
