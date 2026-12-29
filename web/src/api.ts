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
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export class PlannerApiClient {
  private readonly baseUrl: string;
  private readonly fetchImpl: FetchLike;

  constructor(options?: { baseUrl?: string; fetchImpl?: FetchLike }) {
    this.baseUrl = (options?.baseUrl ?? '').replace(/\/+$/, '');
    this.fetchImpl = options?.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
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
}
