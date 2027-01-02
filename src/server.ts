import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { extname, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import pg from 'pg';
import { extractBearerToken } from './auth.ts';
import { runMigrations } from './db/migrate.ts';
import { renderICalendar } from './ical.ts';
import { MemoryPlannerStore } from './memory_store.ts';
import { PostgresPlannerStore } from './pg_store.ts';
import { PlannerError } from './planner.ts';
import {
  createServerRateLimiters,
  rateLimitHeaders,
  resolveClientIp,
  type RateLimitConfig,
} from './rate_limit.ts';
import type { GroupSession, PlannerStore, User } from './store.ts';
import { RealtimeHub } from './ws.ts';

const MAX_BODY_BYTES = 16_384;
const DEFAULT_HEALTH_TIMEOUT_MS = 2_000;
const REQUEST_ID_RE = /^[A-Za-z0-9._-]{1,64}$/;

const WEB_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self' ws: wss:; base-uri 'none'; frame-ancestors 'none'; form-action 'self'";

const STATIC_MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

export interface PlannerServerOptions {
  staticDir?: string;
  realtimeHub?: RealtimeHub;
  rateLimits?: RateLimitConfig | false;
  trustProxy?: boolean;
  healthTimeoutMs?: number;
}

function resolveRequestId(req: IncomingMessage): string {
  const raw = req.headers['x-request-id'];
  const val = Array.isArray(raw) ? raw[0] : raw;
  if (val && REQUEST_ID_RE.test(val.trim())) {
    return val.trim();
  }
  return randomUUID();
}

async function pingWithTimeout(store: PlannerStore, timeoutMs: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      store.ping(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('Health check timed out')), timeoutMs);
        timer.unref();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function tryServeStatic(
  staticRoot: string,
  pathname: string,
  res: ServerResponse,
): boolean {
  let targetPath: string | null = null;
  let cacheControl = 'no-store';

  if (pathname === '/' || pathname === '/index.html') {
    targetPath = resolve(staticRoot, 'index.html');
  } else if (pathname.startsWith('/assets/')) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(pathname.slice('/assets/'.length));
    } catch {
      return false;
    }
    if (!decoded || decoded.includes('\0') || decoded.includes('\\')) {
      return false;
    }
    const assetsRoot = resolve(staticRoot, 'assets');
    const candidate = resolve(assetsRoot, decoded);
    if (!candidate.startsWith(assetsRoot + sep)) {
      return false;
    }
    targetPath = candidate;
    cacheControl = 'public, max-age=31536000, immutable';
  } else {
    return false;
  }

  if (!existsSync(targetPath)) {
    return false;
  }
  const stat = statSync(targetPath);
  if (!stat.isFile()) {
    return false;
  }
  const contentType = STATIC_MIME_TYPES[extname(targetPath).toLowerCase()];
  if (!contentType) {
    return false;
  }

  const payload = readFileSync(targetPath);
  res.writeHead(200, {
    'Content-Type': contentType,
    'Cache-Control': cacheControl,
    'Content-Security-Policy': WEB_CSP,
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
  });
  res.end(payload);
  return true;
}

async function readJsonObject(req: IncomingMessage): Promise<Record<string, unknown>> {
  const parts: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const b = Buffer.from(chunk);
    size += b.length;
    if (size > MAX_BODY_BYTES) {
      throw new PlannerError(413, 'Request too large');
    }
    parts.push(b);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.concat(parts).toString('utf8'));
  } catch {
    throw new PlannerError(400, 'Invalid JSON');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new PlannerError(400, 'Expected JSON object');
  }
  return parsed as Record<string, unknown>;
}

async function requireAuth(
  req: IncomingMessage,
  store: PlannerStore,
): Promise<{ user: User; token: string }> {
  const token = extractBearerToken(req.headers.authorization);
  if (!token) {
    throw new PlannerError(401, 'Authentication required');
  }
  const user = await store.authenticate(token);
  if (!user) {
    throw new PlannerError(401, 'Invalid or expired authentication token');
  }
  return { user, token };
}

export function createPlannerServer(
  store: PlannerStore,
  options?: PlannerServerOptions,
): Server {
  const staticRoot = options?.staticDir ? resolve(options.staticDir) : null;
  const hub = options?.realtimeHub ?? new RealtimeHub();
  const trustProxy = options?.trustProxy ?? false;
  const healthTimeoutMs = options?.healthTimeoutMs ?? DEFAULT_HEALTH_TIMEOUT_MS;
  const limiters =
    options?.rateLimits === false ? null : createServerRateLimiters(options?.rateLimits);

  const httpServer = createServer(async (req, res) => {
    const requestId = resolveRequestId(req);
    let extraHeaders: Record<string, string> = {};

    function send(status: number, data?: unknown): void {
      res.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'X-Frame-Options': 'DENY',
        'Referrer-Policy': 'no-referrer',
        'X-Request-Id': requestId,
        ...extraHeaders,
      });
      res.end(data === undefined ? undefined : JSON.stringify(data));
    }

    try {
      const path = new URL(req.url ?? '/', 'http://localhost').pathname;

      if (req.method === 'GET' && staticRoot && tryServeStatic(staticRoot, path, res)) {
        return;
      }

      if (req.method === 'GET' && (path === '/health' || path === '/healthz')) {
        try {
          await pingWithTimeout(store, healthTimeoutMs);
          return send(200, { status: 'ok', storage: store.storageType });
        } catch {
          return send(503, { status: 'unavailable', storage: store.storageType });
        }
      }

      if (limiters) {
        const clientIp = resolveClientIp(req, trustProxy);
        const isAuthEndpoint =
          req.method === 'POST' && (path === '/auth/register' || path === '/auth/login');
        const decision = isAuthEndpoint
          ? limiters.auth.consume(clientIp)
          : limiters.api.consume(clientIp);
        extraHeaders = rateLimitHeaders(decision);
        if (!decision.allowed) {
          return send(429, { error: 'Too many requests; retry later' });
        }
      }

      if (req.method === 'POST' && path === '/auth/register') {
        const input = await readJsonObject(req);
        return send(201, await store.register(input.email, input.password));
      }

      if (req.method === 'POST' && path === '/auth/login') {
        const input = await readJsonObject(req);
        return send(200, await store.login(input.email, input.password));
      }

      if (req.method === 'POST' && path === '/auth/logout') {
        const { token } = await requireAuth(req, store);
        await store.revokeToken(token);
        return send(204);
      }

      if (req.method === 'GET' && path === '/auth/me') {
        const { user } = await requireAuth(req, store);
        return send(200, user);
      }

      // Single-use WebSocket upgrade ticket so browser clients never put bearer tokens in URLs.
      if (req.method === 'POST' && path === '/ws/ticket') {
        const { user } = await requireAuth(req, store);
        return send(200, hub.issueTicket(user));
      }

      // Personal study sessions
      if (req.method === 'GET' && path === '/sessions') {
        const { user } = await requireAuth(req, store);
        return send(200, await store.listSessions(user.id));
      }

      if (req.method === 'POST' && path === '/sessions') {
        const { user } = await requireAuth(req, store);
        const created = await store.createSession(user.id, await readJsonObject(req));
        hub.publish([user.id], {
          type: 'personal.session.created',
          actorUserId: user.id,
          payload: { session: created },
        });
        return send(201, created);
      }

      const sessionMatch = /^\/sessions\/(\d+)$/.exec(path);
      if (sessionMatch && req.method === 'PUT') {
        const { user } = await requireAuth(req, store);
        const input = await readJsonObject(req);
        const updated = await store.updateSession(user.id, sessionMatch[1], input.version, input);
        hub.publish([user.id], {
          type: 'personal.session.updated',
          actorUserId: user.id,
          payload: { session: updated },
        });
        return send(200, updated);
      }

      if (sessionMatch && req.method === 'DELETE') {
        const { user } = await requireAuth(req, store);
        const input = await readJsonObject(req);
        await store.deleteSession(user.id, sessionMatch[1], input.version);
        hub.publish([user.id], {
          type: 'personal.session.deleted',
          actorUserId: user.id,
          payload: { sessionId: sessionMatch[1] },
        });
        return send(204);
      }

      // Study groups & membership
      if (req.method === 'GET' && path === '/groups') {
        const { user } = await requireAuth(req, store);
        return send(200, await store.listGroups(user.id));
      }

      if (req.method === 'POST' && path === '/groups') {
        const { user } = await requireAuth(req, store);
        const input = await readJsonObject(req);
        const group = await store.createGroup(user.id, input.name);
        hub.publish([user.id], {
          type: 'group.created',
          actorUserId: user.id,
          groupId: group.id,
          payload: { group },
        });
        return send(201, group);
      }

      const groupInviteMatch = /^\/groups\/([^/]+)\/invitations$/.exec(path);
      if (groupInviteMatch && req.method === 'POST') {
        const { user } = await requireAuth(req, store);
        const input = await readJsonObject(req);
        const invitation = await store.inviteToGroup(user.id, groupInviteMatch[1], input.email);
        const recipients = new Set(await store.getGroupMemberIds(invitation.groupId));
        const invitee = await store.findUserByEmail(invitation.invitedEmail);
        if (invitee) {
          recipients.add(invitee.id);
        }
        hub.publish(recipients, {
          type: 'group.invitation.created',
          actorUserId: user.id,
          groupId: invitation.groupId,
          payload: { invitation },
        });
        return send(201, invitation);
      }

      const revokeInviteMatch = /^\/groups\/([^/]+)\/invitations\/([^/]+)$/.exec(path);
      if (revokeInviteMatch && req.method === 'DELETE') {
        const { user } = await requireAuth(req, store);
        await store.revokeInvitation(user.id, revokeInviteMatch[1], revokeInviteMatch[2]);
        const recipients = await store.getGroupMemberIds(revokeInviteMatch[1]);
        hub.publish(recipients, {
          type: 'group.invitation.updated',
          actorUserId: user.id,
          groupId: revokeInviteMatch[1],
          payload: { invitationId: revokeInviteMatch[2], status: 'revoked' },
        });
        return send(204);
      }

      const leaveGroupMatch = /^\/groups\/([^/]+)\/leave$/.exec(path);
      if (leaveGroupMatch && req.method === 'POST') {
        const { user } = await requireAuth(req, store);
        const priorMembers = await store.getGroupMemberIds(leaveGroupMatch[1]);
        await store.leaveGroup(user.id, leaveGroupMatch[1]);
        hub.publish(priorMembers, {
          type: 'group.member.left',
          actorUserId: user.id,
          groupId: leaveGroupMatch[1],
          payload: { userId: user.id, email: user.email },
        });
        return send(204);
      }

      // Invitations for current user
      if (req.method === 'GET' && path === '/invitations') {
        const { user } = await requireAuth(req, store);
        return send(200, await store.listPendingInvitations(user.email));
      }

      const respondInviteMatch = /^\/invitations\/([^/]+)\/(accept|decline)$/.exec(path);
      if (respondInviteMatch && req.method === 'POST') {
        const { user } = await requireAuth(req, store);
        const decision = respondInviteMatch[2] as 'accept' | 'decline';
        const invitation = await store.respondToInvitation(user, respondInviteMatch[1], decision);
        const members = await store.getGroupMemberIds(invitation.groupId);
        const recipients = new Set([...members, user.id]);
        if (decision === 'accept') {
          hub.publish(recipients, {
            type: 'group.member.joined',
            actorUserId: user.id,
            groupId: invitation.groupId,
            payload: { userId: user.id, email: user.email, invitation },
          });
        } else {
          hub.publish(recipients, {
            type: 'group.invitation.updated',
            actorUserId: user.id,
            groupId: invitation.groupId,
            payload: { invitation },
          });
        }
        return send(200, invitation);
      }

      // Shared study-group sessions
      const groupSessionsMatch = /^\/groups\/([^/]+)\/sessions$/.exec(path);
      if (groupSessionsMatch && req.method === 'GET') {
        const { user } = await requireAuth(req, store);
        return send(200, await store.listGroupSessions(user.id, groupSessionsMatch[1]));
      }

      if (groupSessionsMatch && req.method === 'POST') {
        const { user } = await requireAuth(req, store);
        const created = await store.createGroupSession(
          user.id,
          groupSessionsMatch[1],
          await readJsonObject(req),
        );
        const members = await store.getGroupMemberIds(created.groupId);
        hub.publish(members, {
          type: 'group.session.created',
          actorUserId: user.id,
          groupId: created.groupId,
          payload: { session: created },
        });
        return send(201, created);
      }

      const groupSessionIdMatch = /^\/groups\/([^/]+)\/sessions\/(\d+)$/.exec(path);
      if (groupSessionIdMatch && req.method === 'PUT') {
        const { user } = await requireAuth(req, store);
        const input = await readJsonObject(req);
        const updated = await store.updateGroupSession(
          user.id,
          groupSessionIdMatch[1],
          groupSessionIdMatch[2],
          input.version,
          input,
        );
        const members = await store.getGroupMemberIds(updated.groupId);
        hub.publish(members, {
          type: 'group.session.updated',
          actorUserId: user.id,
          groupId: updated.groupId,
          payload: { session: updated },
        });
        return send(200, updated);
      }

      if (groupSessionIdMatch && req.method === 'DELETE') {
        const { user } = await requireAuth(req, store);
        const input = await readJsonObject(req);
        await store.deleteGroupSession(
          user.id,
          groupSessionIdMatch[1],
          groupSessionIdMatch[2],
          input.version,
        );
        const members = await store.getGroupMemberIds(groupSessionIdMatch[1]);
        hub.publish(members, {
          type: 'group.session.deleted',
          actorUserId: user.id,
          groupId: groupSessionIdMatch[1],
          payload: { sessionId: groupSessionIdMatch[2] },
        });
        return send(204);
      }

      // Consent-gated calendar export (RFC 5545 iCalendar)
      if (req.method === 'GET' && path === '/export/consent') {
        const { user } = await requireAuth(req, store);
        return send(200, await store.getExportConsent(user.id));
      }

      if (req.method === 'PUT' && path === '/export/consent') {
        const { user } = await requireAuth(req, store);
        return send(200, await store.setExportConsent(user.id, await readJsonObject(req)));
      }

      if (req.method === 'GET' && path === '/export/calendar.ics') {
        const { user } = await requireAuth(req, store);
        const consent = await store.getExportConsent(user.id);
        if (!consent.icalExportEnabled) {
          return send(403, { error: 'Calendar export requires explicit user consent' });
        }
        const personalSessions = await store.listSessions(user.id);
        const groupSessions: Array<{ groupName: string; session: GroupSession }> = [];
        if (consent.includeGroupSessions) {
          const groups = await store.listGroups(user.id);
          for (const group of groups) {
            const sessions = await store.listGroupSessions(user.id, group.id);
            for (const session of sessions) {
              groupSessions.push({ groupName: group.name, session });
            }
          }
        }
        const ics = renderICalendar({
          userEmail: user.email,
          personalSessions,
          groupSessions,
        });
        res.writeHead(200, {
          'Content-Type': 'text/calendar; charset=utf-8',
          'Content-Disposition': 'attachment; filename="study-planner.ics"',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
          'X-Frame-Options': 'DENY',
          'Referrer-Policy': 'no-referrer',
          'X-Request-Id': requestId,
          ...extraHeaders,
        });
        res.end(ics);
        return;
      }

      // Privacy, data portability, retention hygiene & self-service account erasure
      if (req.method === 'GET' && path === '/privacy/preferences') {
        const { user } = await requireAuth(req, store);
        return send(200, await store.getPrivacyPreferences(user.id));
      }

      if (req.method === 'PUT' && path === '/privacy/preferences') {
        const { user } = await requireAuth(req, store);
        return send(200, await store.setPrivacyPreferences(user.id, await readJsonObject(req)));
      }

      if (req.method === 'GET' && path === '/privacy/data-export') {
        const { user } = await requireAuth(req, store);
        return send(200, await store.exportUserData(user));
      }

      if (req.method === 'POST' && path === '/privacy/purge-expired') {
        const { user } = await requireAuth(req, store);
        return send(200, await store.purgeExpiredForUser(user.id));
      }

      if (req.method === 'DELETE' && path === '/account') {
        const { user } = await requireAuth(req, store);
        const input = await readJsonObject(req);
        await store.deleteAccount(user.id, input.password);
        hub.disconnectUser(user.id, 1008, 'Account deleted');
        return send(204);
      }

      return send(404, { error: 'Not found' });
    } catch (e) {
      if (e instanceof PlannerError) {
        return send(e.status, { error: e.message });
      }
      return send(500, { error: 'Internal server error' });
    }
  });

  // Slowloris and idle-connection reliability bounds.
  httpServer.headersTimeout = 10_000;
  httpServer.requestTimeout = 30_000;
  httpServer.keepAliveTimeout = 5_000;

  hub.attachToServer(
    httpServer,
    (token) => store.authenticate(token),
    limiters
      ? {
          checkUpgradeAllowed: (req) =>
            limiters.wsUpgrade.consume(resolveClientIp(req, trustProxy)).allowed,
        }
      : undefined,
  );
  return httpServer;
}

export const defaultStore = new MemoryPlannerStore();
export const server = createPlannerServer(defaultStore);

async function startCli(): Promise<void> {
  const host = process.env.HOST ?? '127.0.0.1';
  const port = Number(process.env.PORT ?? '3000');
  const trustProxy = process.env.TRUST_PROXY === 'true';
  let activeStore: PlannerStore = defaultStore;
  if (process.env.DATABASE_URL) {
    const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
    await runMigrations(pool);
    activeStore = new PostgresPlannerStore(pool);
  }
  const defaultStaticDir = resolve(process.cwd(), 'dist/public');
  const staticDir =
    process.env.STATIC_DIR ??
    (existsSync(resolve(defaultStaticDir, 'index.html')) ? defaultStaticDir : undefined);
  const hub = new RealtimeHub();
  const activeServer = createPlannerServer(activeStore, {
    staticDir,
    realtimeHub: hub,
    trustProxy,
  });

  let shuttingDown = false;
  const shutdown = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`Received ${signal}; shutting down planner server gracefully...`);
    hub.closeAll();
    activeServer.close(() => {
      void activeStore.close().finally(() => process.exit(0));
    });
    const forceTimer = setTimeout(() => process.exit(1), 5_000);
    forceTimer.unref();
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  activeServer.listen(port, host, () => {
    console.log(
      `Planner server listening on http://${host}:${port} (storage=${activeStore.storageType}, ui=${staticDir ? 'enabled' : 'disabled'}, trustProxy=${trustProxy})`,
    );
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  startCli().catch((err) => {
    console.error('Failed to start planner server:', err);
    process.exit(1);
  });
}
