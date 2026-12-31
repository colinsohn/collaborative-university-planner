import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import pg from 'pg';
import { runMigrations } from '../src/db/migrate.ts';
import { MemoryPlannerStore } from '../src/memory_store.ts';
import { PostgresPlannerStore } from '../src/pg_store.ts';
import { createPlannerServer } from '../src/server.ts';
import type {
  AuthResult,
  CalendarExportConsent,
  GroupInvitation,
  GroupSession,
  PlannerStore,
  StudyGroup,
} from '../src/store.ts';
import { RealtimeHub } from '../src/ws.ts';
import { TestWsClient } from './ws_client.ts';

function jsonReq(method: string, body?: unknown, token?: string) {
  const headers: Record<string, string> = {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (token) headers.Authorization = `Bearer ${token}`;
  return { method, headers, body: body === undefined ? undefined : JSON.stringify(body) };
}

async function runCollaborationSuite(store: PlannerStore): Promise<void> {
  const hub = new RealtimeHub({ heartbeatIntervalMs: 0 });
  const server = createPlannerServer(store, { realtimeHub: hub });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const port = address.port;
  const base = `http://127.0.0.1:${port}`;

  let aliceWs: TestWsClient | null = null;
  let bobWs: TestWsClient | null = null;
  let carolWs: TestWsClient | null = null;
  let aliceReconnectedWs: TestWsClient | null = null;

  try {
    // 1. Register three users: Alice (group owner), Bob (invitee), Carol (outsider).
    const alice = (await (
      await fetch(
        `${base}/auth/register`,
        jsonReq('POST', { email: 'alice.collab@ucla.edu', password: 'AlicePassword123!' }),
      )
    ).json()) as AuthResult;
    const bob = (await (
      await fetch(
        `${base}/auth/register`,
        jsonReq('POST', { email: 'bob.collab@ucla.edu', password: 'BobPassword123!' }),
      )
    ).json()) as AuthResult;
    const carol = (await (
      await fetch(
        `${base}/auth/register`,
        jsonReq('POST', { email: 'carol.collab@ucla.edu', password: 'CarolPassword123!' }),
      )
    ).json()) as AuthResult;

    // 2. WebSocket auth hardening: unauthenticated upgrade rejected; single-use ticket cannot be replayed.
    await assert.rejects(() => TestWsClient.connect(port, '/ws'), /401/);

    const ticketRes = await fetch(`${base}/ws/ticket`, jsonReq('POST', undefined, alice.token));
    assert.equal(ticketRes.status, 200);
    const { ticket: aliceTicket } = (await ticketRes.json()) as { ticket: string };

    aliceWs = await TestWsClient.connect(port, `/ws?ticket=${encodeURIComponent(aliceTicket)}`);
    const aliceHello = await aliceWs.waitForEvent((e) => e.type === 'connected');
    assert.equal(aliceHello.payload?.userId, alice.user.id);

    // Replaying the consumed ticket must fail closed with 401.
    await assert.rejects(
      () => TestWsClient.connect(port, `/ws?ticket=${encodeURIComponent(aliceTicket)}`),
      /401/,
    );

    const bobTicket = ((await (
      await fetch(`${base}/ws/ticket`, jsonReq('POST', undefined, bob.token))
    ).json()) as { ticket: string }).ticket;
    bobWs = await TestWsClient.connect(port, `/ws?ticket=${encodeURIComponent(bobTicket)}`);
    await bobWs.waitForEvent((e) => e.type === 'connected');

    const carolTicket = ((await (
      await fetch(`${base}/ws/ticket`, jsonReq('POST', undefined, carol.token))
    ).json()) as { ticket: string }).ticket;
    carolWs = await TestWsClient.connect(port, `/ws?ticket=${encodeURIComponent(carolTicket)}`);
    await carolWs.waitForEvent((e) => e.type === 'connected');

    // 3. Alice creates a study group and invites Bob.
    const createGroupRes = await fetch(
      `${base}/groups`,
      jsonReq('POST', { name: 'CS 131 Study Group' }, alice.token),
    );
    assert.equal(createGroupRes.status, 201);
    const group = (await createGroupRes.json()) as StudyGroup;
    assert.equal(group.role, 'owner');
    assert.equal(group.members.length, 1);

    // Non-member Carol gets 404 (anti-enumeration) on group sessions and invitations.
    assert.equal(
      (await fetch(`${base}/groups/${group.id}/sessions`, jsonReq('GET', undefined, carol.token)))
        .status,
      404,
    );
    assert.equal(
      (
        await fetch(
          `${base}/groups/${group.id}/invitations`,
          jsonReq('POST', { email: 'someone@ucla.edu' }, carol.token),
        )
      ).status,
      404,
    );

    const inviteRes = await fetch(
      `${base}/groups/${group.id}/invitations`,
      jsonReq('POST', { email: 'bob.collab@ucla.edu' }, alice.token),
    );
    assert.equal(inviteRes.status, 201);
    const invitation = (await inviteRes.json()) as GroupInvitation;
    assert.equal(invitation.status, 'pending');

    // Bob receives live WS notification for the invitation.
    const inviteEv = await bobWs.waitForEvent((e) => e.type === 'group.invitation.created');
    assert.equal(inviteEv.groupId, group.id);

    // Duplicate pending invitation fails with 409.
    assert.equal(
      (
        await fetch(
          `${base}/groups/${group.id}/invitations`,
          jsonReq('POST', { email: 'bob.collab@ucla.edu' }, alice.token),
        )
      ).status,
      409,
    );

    // Carol cannot accept Bob's invitation (returns 404).
    assert.equal(
      (
        await fetch(
          `${base}/invitations/${invitation.id}/accept`,
          jsonReq('POST', undefined, carol.token),
        )
      ).status,
      404,
    );

    // Bob sees pending invitation and accepts it.
    const pendingInvites = (await (
      await fetch(`${base}/invitations`, jsonReq('GET', undefined, bob.token))
    ).json()) as GroupInvitation[];
    assert.equal(pendingInvites.length, 1);

    const acceptRes = await fetch(
      `${base}/invitations/${invitation.id}/accept`,
      jsonReq('POST', undefined, bob.token),
    );
    assert.equal(acceptRes.status, 200);
    const joinedEv = await aliceWs.waitForEvent((e) => e.type === 'group.member.joined');
    assert.equal(joinedEv.groupId, group.id);

    // Non-owner member Bob cannot send invitations (403).
    assert.equal(
      (
        await fetch(
          `${base}/groups/${group.id}/invitations`,
          jsonReq('POST', { email: 'carol.collab@ucla.edu' }, bob.token),
        )
      ).status,
      403,
    );

    // 4. Shared group sessions: 12-way concurrent overlapping POST race -> 1x201 + 11x409.
    const groupCreateRace = await Promise.all(
      Array.from({ length: 12 }, (_, i) =>
        fetch(
          `${base}/groups/${group.id}/sessions`,
          jsonReq(
            'POST',
            {
              title: `Group Race ${i}`,
              start: 1_800_000_000_000 + i * 1000,
              end: 1_800_003_600_000 + i * 1000,
            },
            i % 2 === 0 ? alice.token : bob.token,
          ),
        ),
      ),
    );
    const winners = groupCreateRace.filter((r) => r.status === 201);
    const conflicts = groupCreateRace.filter((r) => r.status === 409);
    assert.equal(winners.length, 1, 'strictly one concurrent overlapping group session may succeed');
    assert.equal(conflicts.length, 11, 'all other concurrent overlapping creates must fail with 409');
    const createdGroupSession = (await winners[0].json()) as GroupSession;

    // Both Alice and Bob receive the live group.session.created event.
    const aliceCreatedEv = await aliceWs.waitForEvent((e) => e.type === 'group.session.created');
    const bobCreatedEv = await bobWs.waitForEvent((e) => e.type === 'group.session.created');
    assert.equal(aliceCreatedEv.seq, bobCreatedEv.seq);

    // 5. 8-way concurrent optimistic PUT race across Alice & Bob -> 1x200 + 7x409.
    const updateRace = await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        fetch(
          `${base}/groups/${group.id}/sessions/${createdGroupSession.id}`,
          jsonReq(
            'PUT',
            {
              title: `Shared Review v2-${i}`,
              start: createdGroupSession.start,
              end: createdGroupSession.end,
              version: 1,
            },
            i % 2 === 0 ? alice.token : bob.token,
          ),
        ),
      ),
    );
    const updatedWinners = updateRace.filter((r) => r.status === 200);
    const staleConflicts = updateRace.filter((r) => r.status === 409);
    assert.equal(updatedWinners.length, 1);
    assert.equal(staleConflicts.length, 7);
    const updatedGroupSession = (await updatedWinners[0].json()) as GroupSession;
    assert.equal(updatedGroupSession.version, 2);

    const updatedEv = await aliceWs.waitForEvent((e) => e.type === 'group.session.updated');
    const lastSeenSeq = updatedEv.seq;

    // 6. Reconnect catch-up: Alice disconnects, Bob creates a touching session, Alice reconnects with sinceSeq.
    aliceWs.close();
    aliceWs = null;

    const touchingRes = await fetch(
      `${base}/groups/${group.id}/sessions`,
      jsonReq(
        'POST',
        {
          title: 'Post-Disconnect Catchup Session',
          start: updatedGroupSession.end,
          end: updatedGroupSession.end + 3_600_000,
        },
        bob.token,
      ),
    );
    assert.equal(touchingRes.status, 201);
    const catchupSession = (await touchingRes.json()) as GroupSession;

    const reconnectTicket = ((await (
      await fetch(`${base}/ws/ticket`, jsonReq('POST', undefined, alice.token))
    ).json()) as { ticket: string }).ticket;
    aliceReconnectedWs = await TestWsClient.connect(
      port,
      `/ws?ticket=${encodeURIComponent(reconnectTicket)}&sinceSeq=${lastSeenSeq}`,
    );
    await aliceReconnectedWs.waitForEvent((e) => e.type === 'connected');
    const replayedEv = await aliceReconnectedWs.waitForEvent(
      (e) =>
        e.type === 'group.session.created' &&
        (e.payload?.session as { id?: string } | undefined)?.id === catchupSession.id,
    );
    assert.ok(replayedEv.seq > lastSeenSeq);

    // Carol (outsider) must have received ZERO group events!
    await new Promise((r) => setTimeout(r, 40));
    assert.deepEqual(
      carolWs.drainBufferedEvents().filter((e) => e.groupId === group.id),
      [],
      'Non-member Carol must never receive group WebSocket events',
    );

    // 7. Consent-gated iCalendar (.ics) export.
    await fetch(
      `${base}/sessions`,
      jsonReq(
        'POST',
        { title: 'Alice Personal Math', start: 1_800_010_000_000, end: 1_800_013_600_000 },
        alice.token,
      ),
    );

    // Default consent is disabled -> 403 Forbidden.
    const defaultConsent = (await (
      await fetch(`${base}/export/consent`, jsonReq('GET', undefined, alice.token))
    ).json()) as CalendarExportConsent;
    assert.equal(defaultConsent.icalExportEnabled, false);
    assert.equal(defaultConsent.includeGroupSessions, false);

    const blockedExport = await fetch(
      `${base}/export/calendar.ics`,
      jsonReq('GET', undefined, alice.token),
    );
    assert.equal(blockedExport.status, 403);

    // Opt in to personal export only.
    const personalConsentRes = await fetch(
      `${base}/export/consent`,
      jsonReq('PUT', { icalExportEnabled: true, includeGroupSessions: false }, alice.token),
    );
    assert.equal(personalConsentRes.status, 200);

    const personalIcsRes = await fetch(
      `${base}/export/calendar.ics`,
      jsonReq('GET', undefined, alice.token),
    );
    assert.equal(personalIcsRes.status, 200);
    assert.match(personalIcsRes.headers.get('content-type') ?? '', /^text\/calendar/);
    const personalIcs = await personalIcsRes.text();
    assert.match(personalIcs, /SUMMARY:Alice Personal Math/);
    assert.doesNotMatch(personalIcs, /CS 131 Study Group/);

    // Opt in to include shared study-group sessions.
    await fetch(
      `${base}/export/consent`,
      jsonReq('PUT', { icalExportEnabled: true, includeGroupSessions: true }, alice.token),
    );
    const fullIcs = await (
      await fetch(`${base}/export/calendar.ics`, jsonReq('GET', undefined, alice.token))
    ).text();
    assert.match(fullIcs, /SUMMARY:Alice Personal Math/);
    assert.match(fullIcs, /SUMMARY:\[CS 131 Study Group\] Post-Disconnect Catchup Session/);

    // Revoking consent immediately blocks export again (403).
    await fetch(
      `${base}/export/consent`,
      jsonReq('PUT', { icalExportEnabled: false, includeGroupSessions: true }, alice.token),
    );
    const revokedConsent = (await (
      await fetch(`${base}/export/consent`, jsonReq('GET', undefined, alice.token))
    ).json()) as CalendarExportConsent;
    assert.equal(revokedConsent.icalExportEnabled, false);
    assert.equal(revokedConsent.includeGroupSessions, false);
    assert.equal(
      (await fetch(`${base}/export/calendar.ics`, jsonReq('GET', undefined, alice.token))).status,
      403,
    );

    // 8. Member Bob can leave group; owner Alice cannot leave.
    assert.equal(
      (await fetch(`${base}/groups/${group.id}/leave`, jsonReq('POST', undefined, alice.token)))
        .status,
      400,
    );
    assert.equal(
      (await fetch(`${base}/groups/${group.id}/leave`, jsonReq('POST', undefined, bob.token)))
        .status,
      204,
    );
    assert.equal(
      (await fetch(`${base}/groups/${group.id}/sessions`, jsonReq('GET', undefined, bob.token)))
        .status,
      404,
    );
  } finally {
    aliceWs?.close();
    bobWs?.close();
    carolWs?.close();
    aliceReconnectedWs?.close();
    hub.closeAll();
    server.close();
    await once(server, 'close');
  }
}

test('Collaboration, WebSockets, reconnect replay, and consent-gated iCal export (MemoryStore)', async () => {
  const store = new MemoryPlannerStore();
  try {
    await runCollaborationSuite(store);
  } finally {
    await store.close();
  }
});

test(
  'Collaboration, WebSockets, btree_gist group races, and consent-gated iCal export (PostgreSQL)',
  { skip: !process.env.DATABASE_URL },
  async () => {
    const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
    try {
      await runMigrations(pool);
      await pool.query(
        'TRUNCATE calendar_export_consents, group_sessions, group_invitations, group_members, study_groups, auth_tokens, study_sessions, users RESTART IDENTITY CASCADE',
      );
      const store = new PostgresPlannerStore(pool);
      await runCollaborationSuite(store);
    } finally {
      await pool.end();
    }
  },
);
