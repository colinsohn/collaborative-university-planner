import type { PlannerApiClient } from './api.ts';

export type RealtimeConnectionState = 'connecting' | 'connected' | 'reconnecting' | 'offline';

export type RealtimeClientEvent = {
  seq: number;
  type: string;
  emittedAt: string;
  actorUserId?: string;
  groupId?: string;
  payload?: Record<string, unknown>;
};

export interface WebSocketLike {
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onclose: ((ev: unknown) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  close(code?: number, reason?: string): void;
  send(data: string): void;
}

export type WebSocketFactory = (url: string) => WebSocketLike;

export interface RealtimeClientOptions {
  apiClient: PlannerApiClient;
  token: string;
  onEvent: (event: RealtimeClientEvent) => void;
  onStateChange: (state: RealtimeConnectionState) => void;
  onResync?: () => void;
  wsFactory?: WebSocketFactory;
  baseBackoffMs?: number;
  maxBackoffMs?: number;
}

function buildWsUrl(baseUrl: string, ticket: string, sinceSeq: number | null): string {
  const origin =
    baseUrl ||
    (typeof globalThis.location !== 'undefined' ? globalThis.location.origin : 'http://127.0.0.1:3000');
  const wsOrigin = origin.replace(/^http:/i, 'ws:').replace(/^https:/i, 'wss:');
  const params = new URLSearchParams({ ticket });
  if (sinceSeq !== null && sinceSeq > 0) {
    params.set('sinceSeq', String(sinceSeq));
  }
  return `${wsOrigin}/ws?${params.toString()}`;
}

export class PlannerRealtimeClient {
  private readonly options: RealtimeClientOptions;
  private readonly baseBackoffMs: number;
  private readonly maxBackoffMs: number;
  private socket: WebSocketLike | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;
  private attempt = 0;
  private lastSeq: number | null = null;
  private hasConnectedOnce = false;

  constructor(options: RealtimeClientOptions) {
    this.options = options;
    this.baseBackoffMs = options.baseBackoffMs ?? 250;
    this.maxBackoffMs = options.maxBackoffMs ?? 4_000;
  }

  start(): void {
    const factory =
      this.options.wsFactory ??
      (typeof globalThis.WebSocket === 'function'
        ? (url: string) => new globalThis.WebSocket(url) as unknown as WebSocketLike
        : null);
    if (!factory) {
      this.options.onStateChange('offline');
      return;
    }
    this.stopped = false;
    void this.connect(factory);
  }

  stop(): void {
    this.stopped = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.socket) {
      try {
        this.socket.onopen = null;
        this.socket.onmessage = null;
        this.socket.onclose = null;
        this.socket.onerror = null;
        this.socket.close(1000, 'Client disconnect');
      } catch {
        // Ignore close errors during teardown.
      }
      this.socket = null;
    }
  }

  private async connect(factory: WebSocketFactory): Promise<void> {
    if (this.stopped) return;
    this.options.onStateChange(this.hasConnectedOnce ? 'reconnecting' : 'connecting');

    let ticket: string;
    try {
      const res = await this.options.apiClient.createWsTicket(this.options.token);
      ticket = res.ticket;
    } catch {
      this.scheduleReconnect(factory);
      return;
    }
    if (this.stopped) return;

    const url = buildWsUrl(this.options.apiClient.getBaseUrl(), ticket, this.lastSeq);
    let ws: WebSocketLike;
    try {
      ws = factory(url);
    } catch {
      this.scheduleReconnect(factory);
      return;
    }
    this.socket = ws;

    ws.onopen = () => {
      if (this.stopped) return;
      const wasReconnect = this.hasConnectedOnce;
      this.hasConnectedOnce = true;
      this.attempt = 0;
      this.options.onStateChange('connected');
      if (wasReconnect && this.options.onResync) {
        this.options.onResync();
      }
    };

    ws.onmessage = (ev) => {
      if (this.stopped || typeof ev.data !== 'string') return;
      let parsed: RealtimeClientEvent;
      try {
        parsed = JSON.parse(ev.data) as RealtimeClientEvent;
      } catch {
        return;
      }
      if (typeof parsed.seq === 'number' && parsed.seq > (this.lastSeq ?? 0)) {
        this.lastSeq = parsed.seq;
      }
      if (parsed.type === 'resync_required' && this.options.onResync) {
        this.options.onResync();
        return;
      }
      this.options.onEvent(parsed);
    };

    ws.onerror = () => {
      // onclose handles reconnect scheduling.
    };

    ws.onclose = () => {
      if (this.stopped) return;
      this.socket = null;
      this.scheduleReconnect(factory);
    };
  }

  private scheduleReconnect(factory: WebSocketFactory): void {
    if (this.stopped) return;
    this.options.onStateChange('reconnecting');
    const delay = Math.min(this.maxBackoffMs, this.baseBackoffMs * 2 ** this.attempt);
    this.attempt += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.connect(factory);
    }, delay);
  }
}
