import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { MemoryPlannerStore } from '../src/memory_store.ts';
import {
  TokenBucketLimiter,
  resolveClientIp,
} from '../src/rate_limit.ts';
import { createPlannerServer } from '../src/server.ts';
import { auditCssContrast, contrastRatio } from '../src/wcag.ts';
import { RealtimeHub } from '../src/ws.ts';
import { TestWsClient } from './ws_client.ts';

test('TokenBucketLimiter enforces burst, linear refill, Retry-After, and bounded maxKeys eviction', () => {
  let now = 1_000_000;
  const limiter = new TokenBucketLimiter({
    capacity: 3,
    windowMs: 3_000, // 1 token per second
    maxKeys: 16,
    nowMs: () => now,
  });

  const r1 = limiter.consume('10.0.0.1');
  const r2 = limiter.consume('10.0.0.1');
  const r3 = limiter.consume('10.0.0.1');
  const r4 = limiter.consume('10.0.0.1');
  assert.equal(r1.allowed, true);
  assert.equal(r1.remaining, 2);
  assert.equal(r2.allowed, true);
  assert.equal(r3.allowed, true);
  assert.equal(r3.remaining, 0);
  assert.equal(r4.allowed, false);
  assert.equal(r4.retryAfterSec, 1);

  // Advance clock by 1 second -> 1 token refilled.
  now += 1_000;
  const r5 = limiter.consume('10.0.0.1');
  assert.equal(r5.allowed, true);
  assert.equal(r5.remaining, 0);

  // High-cardinality IP spray stays strictly bounded by maxKeys.
  for (let i = 0; i < 100; i += 1) {
    limiter.consume(`198.51.100.${i}`);
  }
  assert.ok(limiter.trackedKeyCount <= 16, `tracked keys ${limiter.trackedKeyCount} exceeded cap`);
});

test('resolveClientIp ignores X-Forwarded-For unless trustProxy is enabled', () => {
  const fakeReq = {
    headers: { 'x-forwarded-for': '203.0.113.9, 10.0.0.2' },
    socket: { remoteAddress: '127.0.0.1' },
  } as unknown as Parameters<typeof resolveClientIp>[0];

  assert.equal(resolveClientIp(fakeReq, false), '127.0.0.1');
  assert.equal(resolveClientIp(fakeReq, true), '203.0.113.9');
});

test('HTTP rate limiting (auth, API, WS upgrade), X-Request-Id, and /healthz timeout fail-closed', async () => {
  const store = new MemoryPlannerStore();
  let hangPing = false;
  const basePing = store.ping.bind(store);
  store.ping = async () => {
    if (hangPing) {
      await new Promise((r) => setTimeout(r, 250));
    }
    return basePing();
  };

  let now = 10_000_000;
  const hub = new RealtimeHub({ heartbeatIntervalMs: 0 });
  const server = createPlannerServer(store, {
    realtimeHub: hub,
    trustProxy: false,
    healthTimeoutMs: 40,
    rateLimits: {
      auth: { capacity: 2, windowMs: 60_000 },
      api: { capacity: 4, windowMs: 60_000 },
      wsUpgrade: { capacity: 1, windowMs: 60_000 },
      nowMs: () => now,
    },
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');
  const base = `http://127.0.0.1:${addr.port}`;

  try {
    // 1. /healthz passes when healthy and fails fast with 503 on hung backend.
    const healthy = await fetch(`${base}/healthz`, {
      headers: { 'X-Request-Id': 'req-smoke-01' },
    });
    assert.equal(healthy.status, 200);
    assert.equal(healthy.headers.get('x-request-id'), 'req-smoke-01');

    // Invalid X-Request-Id header is replaced with a fresh UUID.
    const sanitized = await fetch(`${base}/healthz`, {
      headers: { 'X-Request-Id': 'bad header with spaces!' },
    });
    assert.equal(sanitized.status, 200);
    const assignedId = sanitized.headers.get('x-request-id') ?? '';
    assert.match(assignedId, /^[0-9a-f-]{36}$/i);

    hangPing = true;
    const degraded = await fetch(`${base}/healthz`);
    assert.equal(degraded.status, 503);
    hangPing = false;

    // 2. Auth bucket allows 2 requests then returns 429 even if attacker spoofs X-Forwarded-For.
    const auth1 = await fetch(`${base}/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.1' },
      body: JSON.stringify({ email: 'rl@ucla.edu', password: 'StrongPassword123!' }),
    });
    assert.equal(auth1.status, 201);
    assert.equal(auth1.headers.get('x-ratelimit-limit'), '2');
    assert.equal(auth1.headers.get('x-ratelimit-remaining'), '1');
    const authPayload = (await auth1.json()) as { token: string };

    const auth2 = await fetch(`${base}/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.2' },
      body: JSON.stringify({ email: 'rl@ucla.edu', password: 'StrongPassword123!' }),
    });
    assert.equal(auth2.status, 200);

    const auth3 = await fetch(`${base}/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.3' },
      body: JSON.stringify({ email: 'rl@ucla.edu', password: 'StrongPassword123!' }),
    });
    assert.equal(auth3.status, 429);
    assert.ok(Number(auth3.headers.get('retry-after')) >= 1);

    // 3. WebSocket upgrade rate limit allows 1 upgrade then rejects the 2nd with 429.
    const ticketRes = await fetch(`${base}/ws/ticket`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${authPayload.token}` },
    });
    assert.equal(ticketRes.status, 200);
    const { ticket } = (await ticketRes.json()) as { ticket: string };
    const ws1 = await TestWsClient.connect(addr.port, `/ws?ticket=${encodeURIComponent(ticket)}`);
    await ws1.waitForEvent((e) => e.type === 'connected');
    ws1.close();

    const ticket2Res = await fetch(`${base}/ws/ticket`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${authPayload.token}` },
    });
    const { ticket: ticket2 } = (await ticket2Res.json()) as { ticket: string };
    await assert.rejects(
      () => TestWsClient.connect(addr.port, `/ws?ticket=${encodeURIComponent(ticket2)}`),
      /429/,
    );

    // 4. API bucket allows 4 calls total (2 tickets already consumed), then returns 429 on 5th.
    const api3 = await fetch(`${base}/sessions`, {
      headers: { Authorization: `Bearer ${authPayload.token}` },
    });
    assert.equal(api3.status, 200);
    const api4 = await fetch(`${base}/sessions`, {
      headers: { Authorization: `Bearer ${authPayload.token}` },
    });
    assert.equal(api4.status, 200);
    const api5 = await fetch(`${base}/sessions`, {
      headers: { Authorization: `Bearer ${authPayload.token}` },
    });
    assert.equal(api5.status, 429);

    // Advancing clock refills API bucket cleanly.
    now += 60_000;
    const recovered = await fetch(`${base}/sessions`, {
      headers: { Authorization: `Bearer ${authPayload.token}` },
    });
    assert.equal(recovered.status, 200);
  } finally {
    hub.closeAll();
    server.close();
    await once(server, 'close');
  }
});

test('WCAG 2.1 AA contrast math and production stylesheet pass all contrast & motion checks', () => {
  assert.equal(contrastRatio('#000000', '#ffffff'), 21);
  assert.equal(contrastRatio('#ffffff', '#ffffff'), 1);

  const cssPath = resolve(process.cwd(), 'web/src/styles.css');
  const cssText = readFileSync(cssPath, 'utf8');
  const audit = auditCssContrast(cssText);
  assert.equal(audit.hasFocusVisibleRule, true);
  assert.equal(audit.hasReducedMotionRule, true);
  assert.equal(audit.hasSkipLinkFocusRule, true);
  for (const check of audit.contrastChecks) {
    assert.equal(
      check.passed,
      true,
      `WCAG contrast failed for ${check.name}: ${check.ratio}:1 < ${check.minRequired}:1`,
    );
  }
  assert.equal(audit.passed, true);
});
