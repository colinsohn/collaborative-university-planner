import { createServer, type IncomingMessage } from 'node:http';
import { pathToFileURL } from 'node:url';
import { Planner, PlannerError } from './planner.ts';
const planner = new Planner();
async function body(req: IncomingMessage): Promise<Record<string, unknown>> {
  const parts: Buffer[] = []; let size = 0;
  for await (const chunk of req) { const b = Buffer.from(chunk); size += b.length; if (size > 16_384) throw new PlannerError(413, 'Request too large'); parts.push(b); }
  let parsed: unknown;
  try { parsed = JSON.parse(Buffer.concat(parts).toString('utf8')); } catch { throw new PlannerError(400, 'Invalid JSON'); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new PlannerError(400, 'Expected JSON object');
  return parsed as Record<string, unknown>;
}
export const server = createServer(async (req, res) => {
  function send(status: number, data?: unknown) { res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(data === undefined ? undefined : JSON.stringify(data)); }
  try {
    const path = new URL(req.url ?? '/', 'http://localhost').pathname;
    if (req.method === 'GET' && path === '/health') return send(200, { status: 'ok' });
    if (req.method === 'GET' && path === '/sessions') return send(200, planner.list());
    if (req.method === 'POST' && path === '/sessions') return send(201, planner.create(await body(req)));
    const match = /^\/sessions\/(\d+)$/.exec(path);
    if (match && req.method === 'PUT') { const input = await body(req); return send(200, planner.update(match[1], input.version, input)); }
    if (match && req.method === 'DELETE') { const input = await body(req); planner.delete(match[1], input.version); return send(204); }
    return send(404, { error: 'Not found' });
  } catch (e) { if (e instanceof PlannerError) return send(e.status, { error: e.message }); return send(500, { error: 'Internal server error' }); }
});
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) server.listen(3000, '127.0.0.1', () => console.log('Local demo on http://127.0.0.1:3000'));
