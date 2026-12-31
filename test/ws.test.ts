import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  RealtimeHub,
  WS_OP_PING,
  WS_OP_TEXT,
  computeWebSocketAccept,
  decodeWsFrame,
  encodeWsFrame,
  isValidWebSocketKey,
} from '../src/ws.ts';

test('RFC 6455 Sec-WebSocket-Accept matches specification test vector', () => {
  // RFC 6455 Section 1.3 official example vector.
  const key = 'dGhlIHNhbXBsZSBub25jZQ==';
  assert.equal(isValidWebSocketKey(key), true);
  assert.equal(computeWebSocketAccept(key), 's3pPLMBiTxaQ9kYGzzhZRbK+xOo=');
  assert.equal(isValidWebSocketKey('not-a-valid-key'), false);
});

test('RFC 6455 frame encode/decode supports tiny and 16-bit masked/unmasked frames', () => {
  for (const payloadStr of ['hello', 'x'.repeat(512)]) {
    const payload = Buffer.from(payloadStr, 'utf8');
    const maskedFrame = encodeWsFrame(WS_OP_TEXT, payload, { masked: true });
    const decoded = decodeWsFrame(maskedFrame, { requireMasked: true });
    assert.equal(decoded.status, 'ok');
    assert.equal(decoded.frame.opcode, WS_OP_TEXT);
    assert.equal(decoded.frame.masked, true);
    assert.equal(decoded.frame.payload.toString('utf8'), payloadStr);
    assert.equal(decoded.frame.totalBytes, maskedFrame.length);
  }
});

test('decodeWsFrame rejects unmasked client frames, oversized frames, and oversized control frames', () => {
  const unmasked = encodeWsFrame(WS_OP_TEXT, Buffer.from('hi'), { masked: false });
  const r1 = decodeWsFrame(unmasked, { requireMasked: true });
  assert.equal(r1.status, 'error');
  assert.equal(r1.closeCode, 1002);

  const oversized = encodeWsFrame(WS_OP_TEXT, Buffer.alloc(1024), { masked: true });
  const r2 = decodeWsFrame(oversized, { requireMasked: true, maxPayloadBytes: 256 });
  assert.equal(r2.status, 'error');
  assert.equal(r2.closeCode, 1009);

  const badPing = encodeWsFrame(WS_OP_PING, Buffer.alloc(130), { masked: true });
  const r3 = decodeWsFrame(badPing, { requireMasked: true });
  assert.equal(r3.status, 'error');
  assert.equal(r3.closeCode, 1002);
});

test('RealtimeHub issues single-use tickets and rejects replay', () => {
  const hub = new RealtimeHub({ heartbeatIntervalMs: 0 });
  try {
    const { ticket } = hub.issueTicket({ id: 'u1', email: 'alice@ucla.edu' });
    const first = hub.consumeTicket(ticket);
    assert.deepEqual(first, { id: 'u1', email: 'alice@ucla.edu' });
    assert.equal(hub.consumeTicket(ticket), null, 'ticket must be single-use');
  } finally {
    hub.closeAll();
  }
});
