import { createHash, randomBytes } from 'node:crypto';
import type { IncomingMessage, Server } from 'node:http';
import type { Duplex } from 'node:stream';
import type { User } from './store.ts';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_CLIENT_FRAME_BYTES = 16_384;
const DEFAULT_MAX_CONNECTIONS = 256;
const DEFAULT_TICKET_TTL_MS = 30_000;
const EVENT_HISTORY_LIMIT = 256;

export const WS_OP_CONTINUATION = 0x0;
export const WS_OP_TEXT = 0x1;
export const WS_OP_BINARY = 0x2;
export const WS_OP_CLOSE = 0x8;
export const WS_OP_PING = 0x9;
export const WS_OP_PONG = 0xa;

export type DecodedWsFrame = {
  fin: boolean;
  opcode: number;
  masked: boolean;
  payload: Buffer;
  totalBytes: number;
};

export function computeWebSocketAccept(secWebSocketKey: string): string {
  return createHash('sha1')
    .update(secWebSocketKey.trim() + WS_GUID, 'utf8')
    .digest('base64');
}

export function isValidWebSocketKey(key: string | undefined): key is string {
  if (!key) return false;
  const trimmed = key.trim();
  if (!/^[A-Za-z0-9+/]{22}==$/.test(trimmed)) return false;
  return Buffer.from(trimmed, 'base64').length === 16;
}

export function encodeWsFrame(
  opcode: number,
  payload: Buffer,
  options?: { masked?: boolean; fin?: boolean },
): Buffer {
  const finBit = (options?.fin ?? true) ? 0x80 : 0x00;
  const masked = options?.masked ?? false;
  const maskBit = masked ? 0x80 : 0x00;
  const len = payload.length;

  let headerLen = 2;
  if (len >= 126 && len < 65_536) {
    headerLen += 2;
  } else if (len >= 65_536) {
    headerLen += 8;
  }
  if (masked) {
    headerLen += 4;
  }

  const out = Buffer.allocUnsafe(headerLen + len);
  out[0] = finBit | (opcode & 0x0f);
  let offset = 2;

  if (len < 126) {
    out[1] = maskBit | len;
  } else if (len < 65_536) {
    out[1] = maskBit | 126;
    out.writeUInt16BE(len, 2);
    offset = 4;
  } else {
    out[1] = maskBit | 127;
    out.writeBigUInt64BE(BigInt(len), 2);
    offset = 10;
  }

  if (masked) {
    const maskKey = randomBytes(4);
    maskKey.copy(out, offset);
    offset += 4;
    for (let i = 0; i < len; i += 1) {
      out[offset + i] = payload[i] ^ maskKey[i & 3];
    }
  } else {
    payload.copy(out, offset);
  }

  return out;
}

export type FrameDecodeResult =
  | { status: 'incomplete' }
  | { status: 'error'; closeCode: number; reason: string }
  | { status: 'ok'; frame: DecodedWsFrame };

export function decodeWsFrame(
  buffer: Buffer,
  options?: { requireMasked?: boolean; maxPayloadBytes?: number },
): FrameDecodeResult {
  if (buffer.length < 2) {
    return { status: 'incomplete' };
  }
  const b0 = buffer[0];
  const b1 = buffer[1];
  const rsv = b0 & 0x70;
  if (rsv !== 0) {
    return { status: 'error', closeCode: 1002, reason: 'Unsupported RSV bits' };
  }
  const fin = (b0 & 0x80) !== 0;
  const opcode = b0 & 0x0f;
  const masked = (b1 & 0x80) !== 0;
  if (options?.requireMasked && !masked) {
    return { status: 'error', closeCode: 1002, reason: 'Client frames must be masked' };
  }

  let payloadLen = b1 & 0x7f;
  let offset = 2;

  if (payloadLen === 126) {
    if (buffer.length < 4) return { status: 'incomplete' };
    payloadLen = buffer.readUInt16BE(2);
    offset = 4;
  } else if (payloadLen === 127) {
    if (buffer.length < 10) return { status: 'incomplete' };
    const bigLen = buffer.readBigUInt64BE(2);
    if (bigLen > BigInt(Number.MAX_SAFE_INTEGER)) {
      return { status: 'error', closeCode: 1009, reason: 'Frame payload too large' };
    }
    payloadLen = Number(bigLen);
    offset = 10;
  }

  const maxPayload = options?.maxPayloadBytes ?? MAX_CLIENT_FRAME_BYTES;
  if (payloadLen > maxPayload) {
    return { status: 'error', closeCode: 1009, reason: 'Frame exceeds max payload size' };
  }
  // RFC 6455 §5.5: control frames MUST have payload <= 125 and MUST NOT be fragmented.
  if (opcode >= 0x8 && (payloadLen > 125 || !fin)) {
    return { status: 'error', closeCode: 1002, reason: 'Invalid control frame' };
  }

  const maskLen = masked ? 4 : 0;
  const totalBytes = offset + maskLen + payloadLen;
  if (buffer.length < totalBytes) {
    return { status: 'incomplete' };
  }

  let payload: Buffer;
  if (masked) {
    const maskKey = buffer.subarray(offset, offset + 4);
    const maskedPayload = buffer.subarray(offset + 4, totalBytes);
    payload = Buffer.allocUnsafe(payloadLen);
    for (let i = 0; i < payloadLen; i += 1) {
      payload[i] = maskedPayload[i] ^ maskKey[i & 3];
    }
  } else {
    payload = Buffer.from(buffer.subarray(offset, totalBytes));
  }

  return {
    status: 'ok',
    frame: { fin, opcode, masked, payload, totalBytes },
  };
}

export function encodeClosePayload(code: number, reason = ''): Buffer {
  const reasonBuf = Buffer.from(reason, 'utf8').subarray(0, 123);
  const out = Buffer.allocUnsafe(2 + reasonBuf.length);
  out.writeUInt16BE(code, 0);
  reasonBuf.copy(out, 2);
  return out;
}

export type RealtimeEventType =
  | 'connected'
  | 'pong'
  | 'resync_required'
  | 'personal.session.created'
  | 'personal.session.updated'
  | 'personal.session.deleted'
  | 'group.created'
  | 'group.invitation.created'
  | 'group.invitation.updated'
  | 'group.member.joined'
  | 'group.member.left'
  | 'group.session.created'
  | 'group.session.updated'
  | 'group.session.deleted';

export type RealtimeEvent = {
  seq: number;
  type: RealtimeEventType;
  emittedAt: string;
  actorUserId?: string;
  groupId?: string;
  payload?: Record<string, unknown>;
};

type StoredEvent = {
  event: RealtimeEvent;
  recipients: ReadonlySet<string>;
};

type TicketRecord = {
  user: User;
  expiresAtMs: number;
};

type ClientConnection = {
  id: string;
  user: User;
  socket: Duplex;
  buffer: Buffer;
  closed: boolean;
};

function rejectUpgrade(socket: Duplex, status: number, text: string): void {
  if (!socket.destroyed) {
    socket.write(
      `HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Type: text/plain\r\nContent-Length: ${Buffer.byteLength(text)}\r\n\r\n${text}`,
    );
    socket.destroy();
  }
}

export interface RealtimeHubOptions {
  maxConnections?: number;
  ticketTtlMs?: number;
  heartbeatIntervalMs?: number;
}

export class RealtimeHub {
  private readonly connections = new Map<string, ClientConnection>();
  private readonly connectionsByUser = new Map<string, Set<ClientConnection>>();
  private readonly tickets = new Map<string, TicketRecord>();
  private readonly history: StoredEvent[] = [];
  private readonly maxConnections: number;
  private readonly ticketTtlMs: number;
  private seq = 0;
  private nextConnId = 1;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;

  constructor(options?: RealtimeHubOptions) {
    this.maxConnections = options?.maxConnections ?? DEFAULT_MAX_CONNECTIONS;
    this.ticketTtlMs = options?.ticketTtlMs ?? DEFAULT_TICKET_TTL_MS;
    const heartbeatMs = options?.heartbeatIntervalMs ?? 25_000;
    if (heartbeatMs > 0) {
      this.heartbeatTimer = setInterval(() => {
        for (const conn of this.connections.values()) {
          this.sendFrame(conn, WS_OP_PING, Buffer.alloc(0));
        }
      }, heartbeatMs);
      this.heartbeatTimer.unref();
    }
  }

  get activeConnectionCount(): number {
    return this.connections.size;
  }

  get currentSeq(): number {
    return this.seq;
  }

  /** Issue a single-use, short-lived WebSocket upgrade ticket so bearer tokens never appear in URLs. */
  issueTicket(user: User): { ticket: string; expiresAt: string } {
    this.pruneExpiredTickets();
    const ticket = randomBytes(24).toString('base64url');
    const expiresAtMs = Date.now() + this.ticketTtlMs;
    this.tickets.set(ticket, {
      user: { id: user.id, email: user.email },
      expiresAtMs,
    });
    return { ticket, expiresAt: new Date(expiresAtMs).toISOString() };
  }

  consumeTicket(ticket: string): User | null {
    const rec = this.tickets.get(ticket);
    if (!rec) return null;
    this.tickets.delete(ticket);
    if (rec.expiresAtMs <= Date.now()) {
      return null;
    }
    return rec.user;
  }

  private pruneExpiredTickets(): void {
    const now = Date.now();
    for (const [key, rec] of this.tickets) {
      if (rec.expiresAtMs <= now) {
        this.tickets.delete(key);
      }
    }
  }

  attachToServer(
    server: Server,
    authenticateBearer: (rawToken: string) => Promise<User | null>,
    options?: { checkUpgradeAllowed?: (req: IncomingMessage) => boolean },
  ): void {
    server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
      if (options?.checkUpgradeAllowed && !options.checkUpgradeAllowed(req)) {
        rejectUpgrade(socket, 429, 'Too Many Requests');
        return;
      }
      void this.handleUpgrade(req, socket, head, authenticateBearer);
    });
    server.on('close', () => {
      this.closeAll();
    });
  }

  private async handleUpgrade(
    req: IncomingMessage,
    socket: Duplex,
    head: Buffer,
    authenticateBearer: (rawToken: string) => Promise<User | null>,
  ): Promise<void> {
    try {
      const url = new URL(req.url ?? '/', 'http://localhost');
      if (url.pathname !== '/ws') {
        return rejectUpgrade(socket, 404, 'Not Found');
      }

      if (this.connections.size >= this.maxConnections) {
        return rejectUpgrade(socket, 429, 'Too Many Connections');
      }

      const upgrade = req.headers.upgrade?.toLowerCase();
      const version = req.headers['sec-websocket-version'];
      const key = req.headers['sec-websocket-key'];
      if (upgrade !== 'websocket' || version !== '13' || !isValidWebSocketKey(key)) {
        return rejectUpgrade(socket, 400, 'Bad WebSocket Upgrade Request');
      }

      let user: User | null = null;
      const ticket = url.searchParams.get('ticket');
      if (ticket) {
        user = this.consumeTicket(ticket);
      } else {
        const authHeader = req.headers.authorization;
        if (authHeader) {
          const match = /^Bearer\s+(\S+)$/i.exec(authHeader.trim());
          if (match) {
            user = await authenticateBearer(match[1]);
          }
        }
      }

      if (!user) {
        return rejectUpgrade(socket, 401, 'Unauthorized');
      }

      const accept = computeWebSocketAccept(key);
      socket.write(
        [
          'HTTP/1.1 101 Switching Protocols',
          'Upgrade: websocket',
          'Connection: Upgrade',
          `Sec-WebSocket-Accept: ${accept}`,
          '',
          '',
        ].join('\r\n'),
      );

      const conn: ClientConnection = {
        id: String(this.nextConnId++),
        user,
        socket,
        buffer: head.length > 0 ? Buffer.from(head) : Buffer.alloc(0),
        closed: false,
      };
      this.registerConnection(conn);

      const sinceParam = url.searchParams.get('sinceSeq');
      const sinceSeq = sinceParam !== null && /^\d+$/.test(sinceParam) ? Number(sinceParam) : null;

      this.sendJson(conn, {
        seq: this.seq,
        type: 'connected',
        emittedAt: new Date().toISOString(),
        payload: { userId: user.id, email: user.email },
      });

      if (sinceSeq !== null) {
        this.replayMissedOrResync(conn, sinceSeq);
      }

      socket.on('data', (chunk: Buffer) => {
        this.onSocketData(conn, chunk);
      });
      socket.on('close', () => this.removeConnection(conn));
      socket.on('end', () => this.removeConnection(conn));
      socket.on('error', () => this.removeConnection(conn));

      if (conn.buffer.length > 0) {
        this.drainFrames(conn);
      }
    } catch {
      rejectUpgrade(socket, 500, 'Internal Server Error');
    }
  }

  private registerConnection(conn: ClientConnection): void {
    this.connections.set(conn.id, conn);
    let set = this.connectionsByUser.get(conn.user.id);
    if (!set) {
      set = new Set();
      this.connectionsByUser.set(conn.user.id, set);
    }
    set.add(conn);
  }

  private removeConnection(conn: ClientConnection): void {
    if (conn.closed) return;
    conn.closed = true;
    this.connections.delete(conn.id);
    const set = this.connectionsByUser.get(conn.user.id);
    if (set) {
      set.delete(conn);
      if (set.size === 0) {
        this.connectionsByUser.delete(conn.user.id);
      }
    }
  }

  private onSocketData(conn: ClientConnection, chunk: Buffer): void {
    if (conn.closed) return;
    if (conn.buffer.length + chunk.length > MAX_CLIENT_FRAME_BYTES * 2) {
      this.closeConnection(conn, 1009, 'Buffer limit exceeded');
      return;
    }
    conn.buffer = conn.buffer.length === 0 ? chunk : Buffer.concat([conn.buffer, chunk]);
    this.drainFrames(conn);
  }

  private drainFrames(conn: ClientConnection): void {
    while (!conn.closed && conn.buffer.length > 0) {
      const decoded = decodeWsFrame(conn.buffer, {
        requireMasked: true,
        maxPayloadBytes: MAX_CLIENT_FRAME_BYTES,
      });
      if (decoded.status === 'incomplete') {
        return;
      }
      if (decoded.status === 'error') {
        this.closeConnection(conn, decoded.closeCode, decoded.reason);
        return;
      }
      conn.buffer = conn.buffer.subarray(decoded.frame.totalBytes);
      this.handleFrame(conn, decoded.frame);
    }
  }

  private handleFrame(conn: ClientConnection, frame: DecodedWsFrame): void {
    switch (frame.opcode) {
      case WS_OP_PING:
        this.sendFrame(conn, WS_OP_PONG, frame.payload);
        break;
      case WS_OP_PONG:
        break;
      case WS_OP_CLOSE:
        this.closeConnection(conn, 1000, 'Normal closure');
        break;
      case WS_OP_TEXT: {
        if (!frame.fin) {
          this.closeConnection(conn, 1003, 'Fragmented frames not supported');
          return;
        }
        let msg: unknown;
        try {
          msg = JSON.parse(frame.payload.toString('utf8'));
        } catch {
          return;
        }
        if (!msg || typeof msg !== 'object') return;
        const record = msg as Record<string, unknown>;
        if (record.type === 'ping') {
          this.sendJson(conn, {
            seq: this.seq,
            type: 'pong',
            emittedAt: new Date().toISOString(),
          });
        } else if (
          record.type === 'sync' &&
          typeof record.sinceSeq === 'number' &&
          Number.isSafeInteger(record.sinceSeq) &&
          record.sinceSeq >= 0
        ) {
          this.replayMissedOrResync(conn, record.sinceSeq);
        }
        break;
      }
      default:
        this.closeConnection(conn, 1003, 'Unsupported opcode');
        break;
    }
  }

  private replayMissedOrResync(conn: ClientConnection, sinceSeq: number): void {
    if (sinceSeq >= this.seq) {
      return;
    }
    const oldestAvailable = this.history.length > 0 ? this.history[0].event.seq : this.seq + 1;
    if (sinceSeq + 1 < oldestAvailable) {
      this.sendJson(conn, {
        seq: this.seq,
        type: 'resync_required',
        emittedAt: new Date().toISOString(),
        payload: { sinceSeq, currentSeq: this.seq },
      });
      return;
    }
    for (const item of this.history) {
      if (item.event.seq > sinceSeq && item.recipients.has(conn.user.id)) {
        this.sendJson(conn, item.event);
      }
    }
  }

  private sendFrame(conn: ClientConnection, opcode: number, payload: Buffer): void {
    if (conn.closed || conn.socket.destroyed) return;
    try {
      conn.socket.write(encodeWsFrame(opcode, payload, { masked: false, fin: true }));
    } catch {
      this.removeConnection(conn);
    }
  }

  private sendJson(conn: ClientConnection, event: RealtimeEvent): void {
    const payload = Buffer.from(JSON.stringify(event), 'utf8');
    this.sendFrame(conn, WS_OP_TEXT, payload);
  }

  private closeConnection(conn: ClientConnection, code: number, reason: string): void {
    if (conn.closed) return;
    this.sendFrame(conn, WS_OP_CLOSE, encodeClosePayload(code, reason));
    this.removeConnection(conn);
    if (!conn.socket.destroyed) {
      conn.socket.end();
    }
  }

  /** Publish an ordered real-time event to a specific set of authorized user IDs. */
  publish(
    recipientUserIds: Iterable<string>,
    eventData: Omit<RealtimeEvent, 'seq' | 'emittedAt'>,
  ): RealtimeEvent {
    const recipients = new Set(recipientUserIds);
    this.seq += 1;
    const event: RealtimeEvent = {
      ...eventData,
      seq: this.seq,
      emittedAt: new Date().toISOString(),
    };
    this.history.push({ event, recipients });
    if (this.history.length > EVENT_HISTORY_LIMIT) {
      this.history.shift();
    }

    const encoded = encodeWsFrame(WS_OP_TEXT, Buffer.from(JSON.stringify(event), 'utf8'), {
      masked: false,
      fin: true,
    });
    for (const userId of recipients) {
      const sockets = this.connectionsByUser.get(userId);
      if (!sockets) continue;
      for (const conn of sockets) {
        if (!conn.closed && !conn.socket.destroyed) {
          try {
            conn.socket.write(encoded);
          } catch {
            this.removeConnection(conn);
          }
        }
      }
    }
    return event;
  }

  disconnectUser(userId: string, code = 1008, reason = 'Account session terminated'): number {
    const sockets = this.connectionsByUser.get(userId);
    if (!sockets) return 0;
    const targets = [...sockets];
    for (const conn of targets) {
      this.closeConnection(conn, code, reason);
    }
    for (const [ticket, rec] of this.tickets) {
      if (rec.user.id === userId) {
        this.tickets.delete(ticket);
      }
    }
    return targets.length;
  }

  closeAll(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    for (const conn of [...this.connections.values()]) {
      this.closeConnection(conn, 1001, 'Server shutting down');
    }
    this.tickets.clear();
  }
}
