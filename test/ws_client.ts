import { randomBytes } from 'node:crypto';
import { createConnection, type Socket } from 'node:net';
import {
  WS_OP_CLOSE,
  WS_OP_PING,
  WS_OP_PONG,
  WS_OP_TEXT,
  computeWebSocketAccept,
  decodeWsFrame,
  encodeClosePayload,
  encodeWsFrame,
  type RealtimeEvent,
} from '../src/ws.ts';

export class TestWsClient {
  private readonly socket: Socket;
  private buffer: Buffer = Buffer.alloc(0);
  private readonly messages: RealtimeEvent[] = [];
  private readonly waiters: Array<{
    predicate: (ev: RealtimeEvent) => boolean;
    resolve: (ev: RealtimeEvent) => void;
    reject: (err: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }> = [];
  private closed = false;

  private constructor(socket: Socket, initialData: Buffer) {
    this.socket = socket;
    this.buffer = initialData;
    socket.on('data', (chunk: Buffer) => this.onData(chunk));
    socket.on('close', () => this.onClose());
    socket.on('error', () => this.onClose());
    if (this.buffer.length > 0) {
      this.drain();
    }
  }

  static connect(
    port: number,
    pathWithQuery: string,
    headers?: Record<string, string>,
  ): Promise<TestWsClient> {
    return new Promise((resolve, reject) => {
      const key = randomBytes(16).toString('base64');
      const expectedAccept = computeWebSocketAccept(key);
      const socket = createConnection({ host: '127.0.0.1', port });
      let headerBuf: Buffer = Buffer.alloc(0);
      let handshakeDone = false;

      const fail = (err: Error) => {
        if (!handshakeDone) {
          handshakeDone = true;
          socket.destroy();
          reject(err);
        }
      };

      socket.on('error', (err) => fail(err));
      socket.on('connect', () => {
        const lines = [
          `GET ${pathWithQuery} HTTP/1.1`,
          `Host: 127.0.0.1:${port}`,
          'Upgrade: websocket',
          'Connection: Upgrade',
          `Sec-WebSocket-Key: ${key}`,
          'Sec-WebSocket-Version: 13',
        ];
        if (headers) {
          for (const [k, v] of Object.entries(headers)) {
            lines.push(`${k}: ${v}`);
          }
        }
        lines.push('', '');
        socket.write(lines.join('\r\n'));
      });

      const onHandshakeData = (chunk: Buffer) => {
        headerBuf = headerBuf.length === 0 ? chunk : Buffer.concat([headerBuf, chunk]);
        const sepIdx = headerBuf.indexOf('\r\n\r\n');
        if (sepIdx === -1) return;

        handshakeDone = true;
        socket.off('data', onHandshakeData);
        const rawHeader = headerBuf.subarray(0, sepIdx).toString('utf8');
        const remainder = Buffer.from(headerBuf.subarray(sepIdx + 4));
        const statusLine = rawHeader.split('\r\n')[0] ?? '';
        if (!statusLine.includes(' 101 ')) {
          socket.destroy();
          reject(new Error(`WebSocket handshake rejected: ${statusLine}`));
          return;
        }
        const acceptMatch = /sec-websocket-accept:\s*(\S+)/i.exec(rawHeader);
        if (!acceptMatch || acceptMatch[1] !== expectedAccept) {
          socket.destroy();
          reject(new Error('Invalid Sec-WebSocket-Accept header'));
          return;
        }
        resolve(new TestWsClient(socket, remainder));
      };

      socket.on('data', onHandshakeData);
    });
  }

  private onData(chunk: Buffer): void {
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
    this.drain();
  }

  private drain(): void {
    while (this.buffer.length > 0) {
      const decoded = decodeWsFrame(this.buffer, { requireMasked: false, maxPayloadBytes: 65_536 });
      if (decoded.status === 'incomplete') return;
      if (decoded.status === 'error') {
        this.close();
        return;
      }
      this.buffer = this.buffer.subarray(decoded.frame.totalBytes);
      const { opcode, payload } = decoded.frame;
      if (opcode === WS_OP_PING) {
        this.socket.write(encodeWsFrame(WS_OP_PONG, payload, { masked: true }));
      } else if (opcode === WS_OP_CLOSE) {
        this.onClose();
        return;
      } else if (opcode === WS_OP_TEXT) {
        const event = JSON.parse(payload.toString('utf8')) as RealtimeEvent;
        const waiterIdx = this.waiters.findIndex((w) => w.predicate(event));
        if (waiterIdx !== -1) {
          const waiter = this.waiters.splice(waiterIdx, 1)[0];
          clearTimeout(waiter.timer);
          waiter.resolve(event);
        } else {
          this.messages.push(event);
        }
      }
    }
  }

  private onClose(): void {
    if (this.closed) return;
    this.closed = true;
    for (const w of this.waiters.splice(0)) {
      clearTimeout(w.timer);
      w.reject(new Error('WebSocket closed before expected message arrived'));
    }
  }

  sendJson(payload: unknown): void {
    const buf = Buffer.from(JSON.stringify(payload), 'utf8');
    this.socket.write(encodeWsFrame(WS_OP_TEXT, buf, { masked: true }));
  }

  waitForEvent(
    predicate: (ev: RealtimeEvent) => boolean,
    timeoutMs = 3_000,
  ): Promise<RealtimeEvent> {
    const existingIdx = this.messages.findIndex(predicate);
    if (existingIdx !== -1) {
      return Promise.resolve(this.messages.splice(existingIdx, 1)[0]);
    }
    if (this.closed) {
      return Promise.reject(new Error('WebSocket already closed'));
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.waiters.findIndex((w) => w.timer === timer);
        if (idx !== -1) this.waiters.splice(idx, 1);
        reject(new Error(`Timed out after ${timeoutMs}ms waiting for WebSocket event`));
      }, timeoutMs);
      this.waiters.push({ predicate, resolve, reject, timer });
    });
  }

  drainBufferedEvents(): RealtimeEvent[] {
    return this.messages.splice(0);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (!this.socket.destroyed) {
      try {
        this.socket.write(encodeWsFrame(WS_OP_CLOSE, encodeClosePayload(1000, 'done'), { masked: true }));
      } catch {
        // Ignore write errors on closing socket.
      }
      this.socket.end();
      this.socket.destroy();
    }
  }
}
