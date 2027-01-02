import type { IncomingMessage } from 'node:http';

export interface BucketPolicy {
  /** Maximum burst capacity in tokens. */
  capacity: number;
  /** Time window in milliseconds over which a full capacity refills linearly. */
  windowMs: number;
}

export interface RateLimitDecision {
  allowed: boolean;
  limit: number;
  remaining: number;
  resetAtEpochSec: number;
  retryAfterSec: number;
}

type BucketState = {
  tokens: number;
  lastRefillMs: number;
  lastSeenMs: number;
};

export interface TokenBucketLimiterOptions {
  capacity: number;
  windowMs: number;
  maxKeys?: number;
  nowMs?: () => number;
}

/**
 * Dependency-free, bounded-memory token-bucket rate limiter.
 *
 * Uses continuous linear refill (tokens += elapsed * capacity / windowMs) and evicts
 * stale or oldest entries when tracked keys exceed `maxKeys` so high-cardinality
 * IP-spray traffic cannot cause unbounded heap growth.
 */
export class TokenBucketLimiter {
  readonly capacity: number;
  readonly windowMs: number;
  private readonly maxKeys: number;
  private readonly nowMs: () => number;
  private readonly buckets = new Map<string, BucketState>();

  constructor(options: TokenBucketLimiterOptions) {
    if (!Number.isFinite(options.capacity) || options.capacity < 1) {
      throw new RangeError('capacity must be >= 1');
    }
    if (!Number.isFinite(options.windowMs) || options.windowMs < 1) {
      throw new RangeError('windowMs must be >= 1');
    }
    this.capacity = Math.floor(options.capacity);
    this.windowMs = Math.floor(options.windowMs);
    this.maxKeys = Math.max(16, Math.floor(options.maxKeys ?? 4_096));
    this.nowMs = options.nowMs ?? (() => Date.now());
  }

  get trackedKeyCount(): number {
    return this.buckets.size;
  }

  private evictIfNeeded(now: number): void {
    if (this.buckets.size < this.maxKeys) return;
    // First remove fully-refilled idle keys (inactive >= windowMs).
    for (const [k, state] of this.buckets) {
      if (now - state.lastSeenMs >= this.windowMs) {
        this.buckets.delete(k);
      }
      if (this.buckets.size < this.maxKeys) return;
    }
    // If still at capacity under active spray, evict oldest-seen keys (FIFO via Map order).
    const toRemove = Math.max(1, Math.ceil(this.maxKeys * 0.1));
    let removed = 0;
    for (const k of this.buckets.keys()) {
      this.buckets.delete(k);
      removed += 1;
      if (removed >= toRemove) break;
    }
  }

  consume(key: string, cost = 1): RateLimitDecision {
    const now = this.nowMs();
    const ratePerMs = this.capacity / this.windowMs;
    let state = this.buckets.get(key);
    if (!state) {
      this.evictIfNeeded(now);
      state = { tokens: this.capacity, lastRefillMs: now, lastSeenMs: now };
      this.buckets.set(key, state);
    } else {
      const elapsed = Math.max(0, now - state.lastRefillMs);
      state.tokens = Math.min(this.capacity, state.tokens + elapsed * ratePerMs);
      state.lastRefillMs = now;
      state.lastSeenMs = now;
      // Refresh LRU ordering.
      this.buckets.delete(key);
      this.buckets.set(key, state);
    }

    if (state.tokens >= cost) {
      state.tokens -= cost;
      const missingTokens = this.capacity - state.tokens;
      const msToFull = missingTokens > 0 ? Math.ceil(missingTokens / ratePerMs) : 0;
      return {
        allowed: true,
        limit: this.capacity,
        remaining: Math.max(0, Math.floor(state.tokens)),
        resetAtEpochSec: Math.ceil((now + msToFull) / 1000),
        retryAfterSec: 0,
      };
    }

    const deficit = cost - state.tokens;
    const retryAfterMs = Math.ceil(deficit / ratePerMs);
    const retryAfterSec = Math.max(1, Math.ceil(retryAfterMs / 1000));
    return {
      allowed: false,
      limit: this.capacity,
      remaining: 0,
      resetAtEpochSec: Math.ceil((now + retryAfterMs) / 1000),
      retryAfterSec,
    };
  }

  reset(): void {
    this.buckets.clear();
  }
}

export interface RateLimitConfig {
  auth?: BucketPolicy;
  api?: BucketPolicy;
  wsUpgrade?: BucketPolicy;
  maxKeys?: number;
  nowMs?: () => number;
}

export const DEFAULT_RATE_LIMITS: Required<Pick<RateLimitConfig, 'auth' | 'api' | 'wsUpgrade'>> = {
  auth: { capacity: 15, windowMs: 60_000 },
  api: { capacity: 300, windowMs: 60_000 },
  wsUpgrade: { capacity: 30, windowMs: 60_000 },
};

export interface ServerRateLimiters {
  auth: TokenBucketLimiter;
  api: TokenBucketLimiter;
  wsUpgrade: TokenBucketLimiter;
}

export function createServerRateLimiters(config?: RateLimitConfig): ServerRateLimiters {
  const authPolicy = config?.auth ?? DEFAULT_RATE_LIMITS.auth;
  const apiPolicy = config?.api ?? DEFAULT_RATE_LIMITS.api;
  const wsPolicy = config?.wsUpgrade ?? DEFAULT_RATE_LIMITS.wsUpgrade;
  return {
    auth: new TokenBucketLimiter({
      ...authPolicy,
      maxKeys: config?.maxKeys,
      nowMs: config?.nowMs,
    }),
    api: new TokenBucketLimiter({
      ...apiPolicy,
      maxKeys: config?.maxKeys,
      nowMs: config?.nowMs,
    }),
    wsUpgrade: new TokenBucketLimiter({
      ...wsPolicy,
      maxKeys: config?.maxKeys,
      nowMs: config?.nowMs,
    }),
  };
}

/**
 * Extract client IP for rate limiting.
 *
 * Security invariant: X-Forwarded-For is IGNORED unless `trustProxy` is explicitly enabled
 * (e.g. behind Google Cloud Run / nginx TLS termination) so direct clients cannot spoof
 * arbitrary headers to bypass auth rate limits.
 */
export function resolveClientIp(req: IncomingMessage, trustProxy: boolean): string {
  if (trustProxy) {
    const raw = req.headers['x-forwarded-for'];
    const headerVal = Array.isArray(raw) ? raw[0] : raw;
    if (headerVal) {
      const first = headerVal.split(',')[0]?.trim();
      if (first && first.length <= 64) {
        return first;
      }
    }
  }
  return req.socket.remoteAddress ?? 'unknown';
}

export function rateLimitHeaders(decision: RateLimitDecision): Record<string, string> {
  const headers: Record<string, string> = {
    'X-RateLimit-Limit': String(decision.limit),
    'X-RateLimit-Remaining': String(decision.remaining),
    'X-RateLimit-Reset': String(decision.resetAtEpochSec),
  };
  if (!decision.allowed) {
    headers['Retry-After'] = String(decision.retryAfterSec);
  }
  return headers;
}
