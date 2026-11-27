import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { StudySession } from '../src/planner.ts';
import { server } from '../src/server.ts';

test('HTTP create, list, stale update, delete, malformed request', async () => {
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  const base = `http://127.0.0.1:${address.port}`;
  const json = (method: string, input: unknown) => ({method, headers:{'Content-Type':'application/json'}, body:JSON.stringify(input)});
  try {
    const health = await fetch(`${base}/health`); assert.equal(health.status, 200); assert.deepEqual(await health.json(), { status: 'ok' });
    const created = await fetch(`${base}/sessions`, json('POST',{title:'Math', start:1000,end:2000})); assert.equal(created.status,201); const s = (await created.json()) as StudySession;
    const list=await fetch(`${base}/sessions`); assert.equal(((await list.json()) as StudySession[]).length,1);
    const update=await fetch(`${base}/sessions/${s.id}`,json('PUT',{...s,title:'Stats'})); assert.equal(update.status,200);
    const stale=await fetch(`${base}/sessions/${s.id}`,json('DELETE',{version:1})); assert.equal(stale.status,409);
    const removed=await fetch(`${base}/sessions/${s.id}`,json('DELETE',{version:2})); assert.equal(removed.status,204);
    const bad=await fetch(`${base}/sessions`,{method:'POST',body:'{'}); assert.equal(bad.status,400);
    const nonObj=await fetch(`${base}/sessions`,json('POST',[])); assert.equal(nonObj.status,400);
    const tooLarge=await fetch(`${base}/sessions`,{method:'POST',body:JSON.stringify({title:'x'.repeat(20_000),start:1000,end:2000})}); assert.equal(tooLarge.status,413);
    const unknown=await fetch(`${base}/unknown`); assert.equal(unknown.status,404);
  } finally { server.close(); await once(server,'close'); }
});
