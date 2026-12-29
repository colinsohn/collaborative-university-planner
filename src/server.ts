import { existsSync, readFileSync, statSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { extname, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import pg from 'pg';
import { extractBearerToken } from './auth.ts';
import { runMigrations } from './db/migrate.ts';
import { MemoryPlannerStore } from './memory_store.ts';
import { PostgresPlannerStore } from './pg_store.ts';
import { PlannerError } from './planner.ts';
import type { PlannerStore, User } from './store.ts';

const MAX_BODY_BYTES = 16_384;

const WEB_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'";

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

  return createServer(async (req, res) => {
    function send(status: number, data?: unknown): void {
      res.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'X-Frame-Options': 'DENY',
      });
      res.end(data === undefined ? undefined : JSON.stringify(data));
    }

    try {
      const path = new URL(req.url ?? '/', 'http://localhost').pathname;

      if (req.method === 'GET' && staticRoot && tryServeStatic(staticRoot, path, res)) {
        return;
      }

      if (req.method === 'GET' && path === '/health') {
        try {
          await store.ping();
          return send(200, { status: 'ok', storage: store.storageType });
        } catch {
          return send(503, { status: 'unavailable', storage: store.storageType });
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

      if (req.method === 'GET' && path === '/sessions') {
        const { user } = await requireAuth(req, store);
        return send(200, await store.listSessions(user.id));
      }

      if (req.method === 'POST' && path === '/sessions') {
        const { user } = await requireAuth(req, store);
        return send(201, await store.createSession(user.id, await readJsonObject(req)));
      }

      const match = /^\/sessions\/(\d+)$/.exec(path);
      if (match && req.method === 'PUT') {
        const { user } = await requireAuth(req, store);
        const input = await readJsonObject(req);
        return send(200, await store.updateSession(user.id, match[1], input.version, input));
      }

      if (match && req.method === 'DELETE') {
        const { user } = await requireAuth(req, store);
        const input = await readJsonObject(req);
        await store.deleteSession(user.id, match[1], input.version);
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
}

export const defaultStore = new MemoryPlannerStore();
export const server = createPlannerServer(defaultStore);

async function startCli(): Promise<void> {
  const host = process.env.HOST ?? '127.0.0.1';
  const port = Number(process.env.PORT ?? '3000');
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
  const activeServer = createPlannerServer(activeStore, { staticDir });
  activeServer.listen(port, host, () => {
    console.log(
      `Planner server listening on http://${host}:${port} (storage=${activeStore.storageType}, ui=${staticDir ? 'enabled' : 'disabled'})`,
    );
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  startCli().catch((err) => {
    console.error('Failed to start planner server:', err);
    process.exit(1);
  });
}
