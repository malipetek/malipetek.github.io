/*
 * The portal's attention outbox: idempotent writes, leased claims, pause,
 * claim-token acknowledgement and the admin routes that expose them.
 *
 * Runs all migrations in memory; no network.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import { portal } from '../src/portal.ts';
import { sha256 } from '../src/shared.ts';
import {
  agentEventCounts,
  agentEventScorecard,
  briefAgentEvent,
  briefedAgentEvents,
  closeBriefedAgentEvents,
  rebindAgentEventSession,
  briefAgentEvents,
  claimAgentEvents,
  closeAgentEvent,
  enqueueAgentEvent,
  enqueueAgentEventSafely,
  listAgentEvents,
  releaseAgentEvent,
} from '../src/agentEvents.ts';

const ADMIN = 'agent-events-admin-token';
const CLIENT = 'agent-events-client-token';

function fixture() {
  const sql = new DatabaseSync(':memory:');
  for (const file of readdirSync(new URL('../migrations/', import.meta.url)).filter((f) => f.endsWith('.sql')).sort()) {
    sql.exec(readFileSync(new URL(`../migrations/${file}`, import.meta.url), 'utf8'));
  }
  const DB = {
    prepare(query: string) {
      let values: any[] = [];
      const stmt = {
        bind(...args: any[]) {
          values = args;
          return stmt;
        },
        async first() {
          return sql.prepare(query).get(...values) ?? null;
        },
        async all() {
          return { results: sql.prepare(query).all(...values) };
        },
        async run() {
          const r = sql.prepare(query).run(...values);
          return { meta: { changes: Number(r.changes) } };
        },
      };
      return stmt;
    },
    async batch(statements: any[]) {
      return Promise.all(statements.map((s) => s.run()));
    },
  };
  const env = {
    DB,
    RATE_LIMIT: { async get() { return null; }, async put() {} },
    SESSION_SECRET: 'test-agent-events-session-secret',
    PORTAL_URL: 'https://ptechsolutions.net',
    PORTAL_FROM_EMAIL: 'portal@ptechsolutions.net',
    MAILER: { async send() { return true; } },
  } as any;

  sql.exec(`
    INSERT INTO users(id,email,role,created_at,verified_at) VALUES
      ('client','client@example.com','client',1,1),
      ('ali','ali@example.com','admin',1,1);
    INSERT INTO projects(id,slug,name,kind,brief,created_by,created_at) VALUES
      ('a','shop','The Shop','existing','{"what":"A shop"}','client',1);
    UPDATE projects SET owner_user_id='client' WHERE id='a';
    INSERT INTO user_projects(user_id,project_id) VALUES ('client','a');
  `);

  const expires = Math.floor(Date.now() / 1000) + 3600;
  const session = sql.prepare('INSERT INTO sessions(token_hash,user_id,expires_at,created_at) VALUES (?,?,?,?)');
  const sessionToken = async (token: string, userId: string) => session.run(await sha256(token), userId, expires, 1);

  const pending: Promise<unknown>[] = [];
  const ctx = { waitUntil(p: Promise<unknown>) { pending.push(p); }, passThroughOnException() {} } as any;
  const request = async (token: string, method: string, path: string, body?: unknown) => {
    const res = await portal.request(
      path,
      {
        method,
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      },
      env,
      ctx,
    );
    await Promise.allSettled(pending.splice(0));
    return res;
  };

  return { sql, env, sessionToken, request };
}

test('the safe enqueue helper never throws out of a committed portal write', async () => {
  const errors: unknown[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => { errors.push(args); };
  try {
    const broken = { DB: { prepare() { throw new Error('no such table'); } } } as any;
    const ok = await enqueueAgentEventSafely(broken, { key: 'k', kind: 'request.created', summary: 'x' });
    assert.equal(ok, false);
    assert.equal(errors.length, 1);
  } finally {
    console.error = original;
  }
});

test('an event key is idempotent; a claim is leased and a stale lease can be claimed again', async () => {
  const { sql, env, sessionToken, request } = fixture();
  await sessionToken(ADMIN, 'ali');
  await sessionToken(CLIENT, 'client');

  const first = await enqueueAgentEvent(env, {
    key: 'ticket:1:created',
    kind: 'request.created',
    ticketId: 1,
    projectId: 'a',
    actorKind: 'client',
    actorId: 'client',
    summary: 'New request #1: Fix the layout',
    payload: { via: 'portal' },
  });
  assert.equal(first.duplicate, false);
  const again = await enqueueAgentEvent(env, {
    key: 'ticket:1:created',
    kind: 'request.created',
    ticketId: 1,
    projectId: 'a',
    summary: 'A duplicate must not add a second row',
  });
  assert.equal(again.duplicate, true);
  assert.equal((sql.prepare('SELECT count(*) AS n FROM agent_events').get() as any).n, 1);

  const one = await claimAgentEvents(env, { claimant: 'poller-a', limit: 10, leaseSeconds: 60 });
  assert.equal(one.items.length, 1);
  assert.ok(one.claimToken);
  assert.equal(one.items[0].attempts, 1);
  assert.equal(one.items[0].payload.via, 'portal');

  const two = await claimAgentEvents(env, { claimant: 'poller-b', limit: 10, leaseSeconds: 60 });
  assert.equal(two.items.length, 0);
  assert.equal(two.claimToken, null);

  // A different claim token cannot close the claim.
  assert.equal(await closeAgentEvent(env, one.items[0].id, 'not-the-token'), null);

  // The lease expires; another poller may take it, and the old token is dead.
  sql.prepare('UPDATE agent_events SET lease_expires_at = 0 WHERE id = ?').run(one.items[0].id);
  const three = await claimAgentEvents(env, { claimant: 'poller-b', limit: 10, leaseSeconds: 60 });
  assert.equal(three.items.length, 1);
  assert.equal(three.items[0].attempts, 2);
  assert.equal(await closeAgentEvent(env, one.items[0].id, one.claimToken!), null);

  const closed = await closeAgentEvent(env, three.items[0].id, three.claimToken!);
  assert.equal(closed?.status, 'done');
  assert.equal((await agentEventCounts(env)).done, 1);

  // The admin route is super-admin only, and the list can be filtered.
  const denied = await request(CLIENT, 'POST', '/admin/agent-events/claim', { claimant: 'client-poller' });
  assert.equal(denied.status, 403);
  const listed = await request(ADMIN, 'GET', '/admin/agent-events?status=done');
  assert.equal(listed.status, 200);
  const listBody = (await listed.json()) as any;
  assert.equal(listBody.items.length, 1);
  assert.equal(listBody.counts.done, 1);
});

test('two concurrent claims cannot both receive the same event', async () => {
  const { env } = fixture();
  await enqueueAgentEvent(env, { key: 'ticket:5:created', kind: 'request.created', ticketId: 5, projectId: 'a', summary: 'New request #5' });
  const [a, b] = await Promise.all([
    claimAgentEvents(env, { claimant: 'poller-a' }),
    claimAgentEvents(env, { claimant: 'poller-b' }),
  ]);
  assert.equal(a.items.length + b.items.length, 1);
  assert.equal((await agentEventCounts(env)).claimed, 1);
});

test('claiming honours the pause setting and release returns a claim to the queue', async () => {
  const { sql, env } = fixture();
  await enqueueAgentEvent(env, { key: 'ticket:2:created', kind: 'request.created', ticketId: 2, projectId: 'a', summary: 'New request #2' });

  sql.prepare("INSERT INTO settings (key, value, updated_at) VALUES ('agentEventsPaused', 'true', 1)").run();
  const paused = await claimAgentEvents(env, { claimant: 'poller-a' });
  assert.equal(paused.paused, true);
  assert.equal(paused.items.length, 0);
  assert.equal((await agentEventCounts(env)).paused, true);

  sql.prepare("UPDATE settings SET value = 'false' WHERE key = 'agentEventsPaused'").run();
  const claimed = await claimAgentEvents(env, { claimant: 'poller-a' });
  assert.equal(claimed.items.length, 1);
  assert.equal(await releaseAgentEvent(env, claimed.items[0].id, 'bad-token'), false);
  assert.equal(await releaseAgentEvent(env, claimed.items[0].id, claimed.claimToken!), true);

  const after = await claimAgentEvents(env, { claimant: 'poller-b' });
  assert.equal(after.items.length, 1);
  assert.equal(after.items[0].attempts, 2);

  const closed = await closeAgentEvent(env, after.items[0].id, after.claimToken!, 'dismissed');
  assert.equal(closed?.status, 'dismissed');
  const all = await listAgentEvents(env, { limit: 10 });
  assert.equal(all.length, 1);
  assert.equal(all[0].status, 'dismissed');
});

test('briefing records the session and stops the event from being claimed again before evidence', async () => {
  const { env } = fixture();
  await enqueueAgentEvent(env, { key: 'ticket:7:created', kind: 'request.created', ticketId: 7, projectId: 'a', summary: 'New request #7' });
  const claimed = await claimAgentEvents(env, { claimant: 'poller-a' });
  assert.equal(claimed.items.length, 1);
  const briefed = await briefAgentEvent(env, claimed.items[0].id, claimed.claimToken!, 'session-7');
  assert.equal(briefed?.status, 'briefed');
  assert.equal(briefed?.session_id, 'session-7');
  assert.ok(briefed?.briefed_at);
  const again = await claimAgentEvents(env, { claimant: 'poller-b' });
  assert.equal(again.items.length, 0);
  const counts = await agentEventCounts(env);
  assert.equal(counts.briefed, 1);
  assert.equal(counts.done, 0);
  assert.equal(await closeAgentEvent(env, briefed!.id, claimed.claimToken!, 'done'), null);
});

test('a group brief is all-or-none and marks every event with one session', async () => {
  const { env, sql } = fixture();
  await enqueueAgentEvent(env, { key: 'ticket:8:a', kind: 'request.created', ticketId: 8, projectId: 'a', summary: 'New request #8' });
  await enqueueAgentEvent(env, { key: 'ticket:8:b', kind: 'request.client_reply', ticketId: 8, projectId: 'a', summary: 'Client added a detail' });
  const claimed = await claimAgentEvents(env, { claimant: 'poller-a' });
  const ids = claimed.items.map((item) => item.id);
  assert.equal(ids.length, 2);

  // One wrong id must not leave half the group briefed.
  const partial = await briefAgentEvents(env, [...ids, 999999], claimed.claimToken!, 'session-8');
  assert.equal(partial.ok, false);
  assert.equal((await agentEventCounts(env)).claimed, 2);

  const briefed = await briefAgentEvents(env, ids, claimed.claimToken!, 'session-8');
  assert.equal(briefed.ok, true);
  assert.deepEqual(briefed.items.map((item) => item.session_id), ['session-8', 'session-8']);
  assert.equal((await agentEventCounts(env)).briefed, 2);

  // A second session cannot re-brief the same group with the old token.
  const again = await briefAgentEvents(env, ids, claimed.claimToken!, 'session-other');
  assert.equal(again.ok, false);
  assert.equal((sql.prepare('SELECT count(*) AS n FROM agent_events WHERE session_id = ?').get('session-other') as any).n, 0);
});

test('a batch brief refuses a group that is already partly briefed', async () => {
  const { env } = fixture();
  await enqueueAgentEvent(env, { key: 'ticket:10:a', kind: 'request.created', ticketId: 10, projectId: 'a', summary: 'New request #10' });
  await enqueueAgentEvent(env, { key: 'ticket:10:b', kind: 'request.client_reply', ticketId: 10, projectId: 'a', summary: 'Reply on #10' });
  const claimed = await claimAgentEvents(env, { claimant: 'poller-a' });
  const ids = claimed.items.map((item) => item.id);
  const one = await briefAgentEvent(env, ids[0], claimed.claimToken!, 'session-10');
  assert.equal(one?.status, 'briefed');
  const refused = await briefAgentEvents(env, ids, claimed.claimToken!, 'session-10');
  assert.equal(refused.ok, false);
  assert.equal((await agentEventCounts(env)).briefed, 1);
  assert.equal((await agentEventCounts(env)).claimed, 1);
});

test('the batch brief admin route validates its group and returns 409 after a lost claim', async () => {
  const { env, sessionToken, request } = fixture();
  await sessionToken(ADMIN, 'ali');
  await enqueueAgentEvent(env, { key: 'ticket:9:a', kind: 'request.created', ticketId: 9, projectId: 'a', summary: 'New request #9' });
  await enqueueAgentEvent(env, { key: 'ticket:9:b', kind: 'request.client_reply', ticketId: 9, projectId: 'a', summary: 'Reply on #9' });
  const claimed = await claimAgentEvents(env, { claimant: 'poller-a' });
  const ids = claimed.items.map((item) => item.id);

  const bad = await request(ADMIN, 'POST', '/admin/agent-events/brief', { claimToken: claimed.claimToken, sessionId: 'session-9', ids: [] });
  assert.equal(bad.status, 400);
  const duplicate = await request(ADMIN, 'POST', '/admin/agent-events/brief', { claimToken: claimed.claimToken, sessionId: 'session-9', ids: [ids[0], ids[0]] });
  assert.equal(duplicate.status, 400);
  const invalid = await request(ADMIN, 'POST', '/admin/agent-events/brief', { claimToken: claimed.claimToken, sessionId: 'session-9', ids: [ids[0], 'x'] });
  assert.equal(invalid.status, 400);
  const lost = await request(ADMIN, 'POST', '/admin/agent-events/brief', { claimToken: 'wrong', sessionId: 'session-9', ids });
  assert.equal(lost.status, 409);

  const ok = await request(ADMIN, 'POST', '/admin/agent-events/brief', { claimToken: claimed.claimToken, sessionId: 'session-9', ids });
  assert.equal(ok.status, 200);
  const body = (await ok.json()) as any;
  assert.equal(body.ok, true);
  assert.equal(body.items.length, 2);
  assert.ok(body.items.every((item: any) => item.status === 'briefed' && item.session_id === 'session-9'));
});

test('the scorecard counts outcomes, redeliveries and waiting time in a window', async () => {
  const { env, sql, sessionToken, request } = fixture();
  await sessionToken(ADMIN, 'ali');
  await sessionToken(CLIENT, 'client');
  const t = Math.floor(Date.now() / 1000);
  // One event done within 10 minutes, one dismissed, one briefed a day ago
  // with no outcome, one pending for two hours, one claimed twice.
  sql.exec(`
    INSERT INTO agent_events(event_key,kind,ticket_id,actor_kind,summary,payload_json,status,attempts,created_at,updated_at,closed_at)
      VALUES
        ('a','request.created',1,'client','a','{}','done',1,${t - 3600},${t - 3000},${t - 3000}),
        ('b','request.client_reply',1,'client','b','{}','dismissed',1,${t - 3600},${t - 1200},${t - 1200}),
        ('c','request.created',2,'client','c','{}','briefed',1,${t - 172800},${t - 172000},NULL),
        ('d','request.created',3,'client','d','{}','pending',1,${t - 7200},${t - 7200},NULL),
        ('e','request.created',4,'client','e','{}','claimed',3,${t - 600},${t - 60},NULL);
    UPDATE agent_events SET briefed_at = ${t - 172000}, session_id = 'session-c' WHERE event_key = 'c';
  `);
  const score = await agentEventScorecard(env, { days: 7 });
  assert.equal(score.totals.created, 5);
  assert.equal(score.totals.done, 1);
  assert.equal(score.totals.dismissed, 1);
  assert.equal(score.totals.briefed, 1);
  assert.equal(score.totals.pending, 1);
  assert.equal(score.totals.claimed, 1);
  assert.equal(score.totals.awaitingEvidence, 1);
  assert.equal(score.redelivered, 1);
  assert.equal(score.sessions, 1);
  assert.equal(score.resolutionRate, 50);
  assert.equal(score.averageMinutesToDone, 10);
  assert.equal(score.oldestPendingMinutes, 120);
  assert.equal(score.paused, false);
  assert.equal(score.windowDays, 7);

  // A one-day window drops the two-day-old briefed event.
  const day = await agentEventScorecard(env, { days: 1 });
  assert.equal(day.totals.created, 4);
  assert.equal(day.totals.awaitingEvidence, 0);

  const denied = await request(CLIENT, 'GET', '/admin/agent-events/scorecard');
  assert.equal(denied.status, 403);
  const route = await request(ADMIN, 'GET', '/admin/agent-events/scorecard?days=1');
  assert.equal(route.status, 200);
  const body = (await route.json()) as any;
  assert.equal(body.windowDays, 1);
  assert.equal(body.totals.created, 4);
});

test('a session closes only the events it was briefed with, once, and records the note', async () => {
  const { env, sql } = fixture();
  await enqueueAgentEvent(env, { key: 'ticket:21:a', kind: 'request.created', ticketId: 21, projectId: 'a', summary: 'New request #21' });
  await enqueueAgentEvent(env, { key: 'ticket:21:b', kind: 'request.client_reply', ticketId: 21, projectId: 'a', summary: 'Reply on #21' });
  await enqueueAgentEvent(env, { key: 'ticket:22:a', kind: 'request.created', ticketId: 22, projectId: 'a', summary: 'New request #22' });
  const claimed = await claimAgentEvents(env, { claimant: 'poller-a', limit: 10 });
  const ids = claimed.items.map((item) => item.id);
  await briefAgentEvents(env, ids.slice(0, 2), claimed.claimToken!, 'session-21');
  await briefAgentEvent(env, ids[2], claimed.claimToken!, 'session-22');

  assert.deepEqual((await briefedAgentEvents(env, 'session-21')).map((event) => event.id), ids.slice(0, 2));

  // Naming another session's event does not close it.
  const narrow = await closeBriefedAgentEvents(env, { sessionId: 'session-21', outcome: 'done', ids: [ids[0], ids[2]] });
  assert.deepEqual(narrow.closed.map((event) => event.id), [ids[0]]);
  assert.deepEqual(narrow.skipped, [ids[2]]);

  // An empty id list closes nothing; the whole session's events need `all`.
  const nothing = await closeBriefedAgentEvents(env, { sessionId: 'session-21', outcome: 'done', ids: [] });
  assert.deepEqual(nothing.closed, []);
  const rest = await closeBriefedAgentEvents(env, {
    sessionId: 'session-21',
    outcome: 'dismissed',
    ids: [],
    all: true,
    note: 'Already handled by the client themselves.',
  });
  assert.deepEqual(rest.closed.map((event) => event.id), [ids[1]]);
  assert.equal(rest.closed[0].status, 'dismissed');
  assert.equal((await briefedAgentEvents(env, 'session-21')).length, 0);

  const again = await closeBriefedAgentEvents(env, { sessionId: 'session-21', outcome: 'done', ids: [] });
  assert.equal(again.closed.length, 0, 'a closed event cannot close twice');
  const note = sql.prepare(`SELECT payload_json FROM agent_events WHERE id = ?`).get(ids[1]) as any;
  assert.equal(JSON.parse(String(note.payload_json)).outcomeNote, 'Already handled by the client themselves.');
  assert.equal((await briefedAgentEvents(env, 'session-22')).length, 1, 'the other session is untouched');
});

test('a briefed group can be rebound to the real session id, once, without stealing', async () => {
  const { env, sql, sessionToken, request } = fixture();
  await sessionToken(ADMIN, 'ali');
  await sessionToken(CLIENT, 'client');
  await enqueueAgentEvent(env, { key: 'ticket:31:a', kind: 'request.created', ticketId: 31, projectId: 'a', summary: 'New request #31' });
  await enqueueAgentEvent(env, { key: 'ticket:31:b', kind: 'request.client_reply', ticketId: 31, projectId: 'a', summary: 'Reply on #31' });
  await enqueueAgentEvent(env, { key: 'ticket:32:a', kind: 'request.created', ticketId: 32, projectId: 'a', summary: 'New request #32' });
  const claimed = await claimAgentEvents(env, { claimant: 'poller', limit: 10 });
  const ids = claimed.items.map((item) => item.id);
  await briefAgentEvents(env, ids.slice(0, 2), claimed.claimToken!, 'draft-1');
  await briefAgentEvent(env, ids[2], claimed.claimToken!, 'draft-2');

  // Only the events still waiting on the draft id move; another session's do not.
  const narrow = await rebindAgentEventSession(env, { fromSessionId: 'draft-1', toSessionId: 'session-real-1', ids: [ids[0], ids[2]] });
  assert.deepEqual(narrow.rebound.map((event) => event.id), [ids[0]]);
  assert.deepEqual(narrow.skipped, [ids[2]]);
  const rest = await rebindAgentEventSession(env, { fromSessionId: 'draft-1', toSessionId: 'session-real-1', ids: [] });
  assert.deepEqual(rest.rebound.map((event) => event.id), [ids[1]]);
  assert.deepEqual((await briefedAgentEvents(env, 'session-real-1')).map((event) => event.id), ids.slice(0, 2));
  assert.deepEqual((await briefedAgentEvents(env, 'draft-1')), []);

  // Once closed, a rebind cannot revive it.
  await closeBriefedAgentEvents(env, { sessionId: 'session-real-1', outcome: 'done', ids: [ids[0]] });
  const afterClose = await rebindAgentEventSession(env, { fromSessionId: 'draft-1', toSessionId: 'session-real-2', ids: [ids[0]] });
  assert.deepEqual(afterClose.rebound, []);
  const row = sql.prepare('SELECT status, session_id FROM agent_events WHERE id = ?').get(ids[0]) as any;
  assert.equal(row.status, 'done');
  assert.equal(row.session_id, 'session-real-1');

  // The route validates its input and is super-admin only.
  assert.equal((await request(CLIENT, 'POST', '/admin/agent-events/session/draft-2/rebind', { sessionId: 'x' })).status, 403);
  assert.equal((await request(ADMIN, 'POST', '/admin/agent-events/session/draft-2/rebind', {})).status, 400);
  assert.equal((await request(ADMIN, 'POST', '/admin/agent-events/session/draft-2/rebind', { sessionId: 'y', ids: ['x'] })).status, 400);
  const ok = await request(ADMIN, 'POST', '/admin/agent-events/session/draft-2/rebind', { sessionId: 'session-real-3', ids: [ids[2]] });
  assert.equal(ok.status, 200);
  assert.equal(((await ok.json()) as any).rebound.length, 1);
});

test('only an orphaned briefed event can be dismissed by an operator, once', async () => {
  const { env, sql, sessionToken, request } = fixture();
  await sessionToken(ADMIN, 'ali');
  await sessionToken(CLIENT, 'client');
  await enqueueAgentEvent(env, { key: 'ticket:41:a', kind: 'request.created', ticketId: 41, projectId: 'a', summary: 'Orphan' });
  await enqueueAgentEvent(env, { key: 'ticket:42:a', kind: 'request.created', ticketId: 42, projectId: 'a', summary: 'Has a session' });
  const claimed = await claimAgentEvents(env, { claimant: 'poller', limit: 10 });
  const [orphan, withSession] = claimed.items.map((item) => item.id);
  // One event reaches 'briefed' with a session, the other with none (a crash
  // between the claim and the brief leaves no session id at all).
  await briefAgentEvent(env, withSession, claimed.claimToken!, 'session-real');
  sql.prepare("UPDATE agent_events SET status = 'briefed', briefed_at = 1 WHERE id = ?").run(orphan);

  assert.equal((await request(CLIENT, 'POST', `/admin/agent-events/${orphan}/dismiss`)).status, 403);
  assert.equal((await request(ADMIN, 'POST', `/admin/agent-events/${withSession}/dismiss`)).status, 409, 'an event with a session is closed by that session');
  const ok = await request(ADMIN, 'POST', `/admin/agent-events/${orphan}/dismiss`);
  assert.equal(ok.status, 200);
  const item = ((await ok.json()) as any).item;
  assert.equal(item.status, 'dismissed');
  const row = sql.prepare('SELECT status, payload_json FROM agent_events WHERE id = ?').get(orphan) as any;
  assert.equal(row.status, 'dismissed');
  assert.ok(String(row.payload_json).includes('dismissedBy'));
  assert.equal((await request(ADMIN, 'POST', `/admin/agent-events/${orphan}/dismiss`)).status, 409, 'a closed event cannot be dismissed twice');
});

test('the outcome route refuses an empty id list unless the caller says all', async () => {
  const { env, sessionToken, request } = fixture();
  await sessionToken(ADMIN, 'ali');
  await enqueueAgentEvent(env, { key: 'ticket:51:a', kind: 'request.created', ticketId: 51, projectId: 'a', summary: 'x' });
  const claimed = await claimAgentEvents(env, { claimant: 'poller' });
  await briefAgentEvents(env, claimed.items.map((item) => item.id), claimed.claimToken!, 'session-51');
  assert.equal((await request(ADMIN, 'POST', '/admin/agent-events/session/session-51/outcome', { outcome: 'done', ids: [] })).status, 400);
  const all = await request(ADMIN, 'POST', '/admin/agent-events/session/session-51/outcome', { outcome: 'dismissed', ids: [], all: true });
  assert.equal(all.status, 200);
  assert.equal(((await all.json()) as any).closed.length, 1);
});

test('an outcome records who decided it: the session or an operator', async () => {
  const { env, sql, sessionToken, request } = fixture();
  await sessionToken(ADMIN, 'ali');
  await enqueueAgentEvent(env, { key: 'ticket:61:a', kind: 'request.created', ticketId: 61, projectId: 'a', summary: 'x' });
  await enqueueAgentEvent(env, { key: 'ticket:62:a', kind: 'request.created', ticketId: 62, projectId: 'a', summary: 'y' });
  const claimed = await claimAgentEvents(env, { claimant: 'poller', limit: 10 });
  const [agentEvent, operatorEvent] = claimed.items.map((item) => item.id);
  await briefAgentEvents(env, [agentEvent], claimed.claimToken!, 'session-61');
  await briefAgentEvent(env, operatorEvent, claimed.claimToken!, 'session-62');

  // A shadow session's own line is the agent's judgement by default.
  await request(ADMIN, 'POST', '/admin/agent-events/session/session-61/outcome', { outcome: 'done', ids: [agentEvent] });
  const agentRow = sql.prepare('SELECT payload_json FROM agent_events WHERE id = ?').get(agentEvent) as any;
  assert.equal(JSON.parse(String(agentRow.payload_json)).decidedBy, 'agent');

  await request(ADMIN, 'POST', '/admin/agent-events/session/session-62/outcome', { outcome: 'dismissed', ids: [operatorEvent], decidedBy: 'operator' });
  const operatorRow = sql.prepare('SELECT payload_json FROM agent_events WHERE id = ?').get(operatorEvent) as any;
  assert.equal(JSON.parse(String(operatorRow.payload_json)).decidedBy, 'operator');
});

test('the scorecard reports who decided each outcome, apart from the pooled rate', async () => {
  const { env, sessionToken, request } = fixture();
  await sessionToken(ADMIN, 'ali');
  for (const id of [71, 72, 73]) {
    await enqueueAgentEvent(env, { key: `ticket:${id}:a`, kind: 'request.created', ticketId: id, projectId: 'a', summary: `#${id}` });
  }
  const claimed = await claimAgentEvents(env, { claimant: 'poller', limit: 10 });
  const ids = claimed.items.map((item) => item.id);
  for (const [index, id] of ids.entries()) await briefAgentEvent(env, id, claimed.claimToken!, `session-${index}`);
  // One accepted by a person, one dismissed by a person, one closed by the session.
  await request(ADMIN, 'POST', `/admin/agent-events/session/session-0/outcome`, { outcome: 'done', ids: [ids[0]], decidedBy: 'operator' });
  await request(ADMIN, 'POST', `/admin/agent-events/session/session-1/outcome`, { outcome: 'dismissed', ids: [ids[1]], decidedBy: 'operator' });
  await request(ADMIN, 'POST', `/admin/agent-events/session/session-2/outcome`, { outcome: 'done', ids: [ids[2]] });

  const card = await agentEventScorecard(env, { days: 7 });
  assert.deepEqual(card.decidedBy, { operator: 2, agent: 1 });
  assert.equal(card.operatorAccepted, 1);
  assert.equal(card.totals.done, 2);
  assert.equal(card.totals.dismissed, 1);
});

test('a rehearsal event is super-admin only, namespaced and never touches a ticket', async () => {
  const { env, sessionToken, request, sql } = fixture();
  await sessionToken(ADMIN, 'ali');
  await sessionToken(CLIENT, 'client');
  assert.equal((await request(CLIENT, 'POST', '/admin/agent-events/rehearsal', {})).status, 403);
  const first = await request(ADMIN, 'POST', '/admin/agent-events/rehearsal', { note: 'run 1' });
  assert.equal(first.status, 200);
  assert.equal(((await first.json()) as any).ok, true);
  const second = await request(ADMIN, 'POST', '/admin/agent-events/rehearsal', {});
  assert.equal(((await second.json()) as any).ok, true);
  const rows = sql.prepare(`SELECT event_key, ticket_id, project_id, summary FROM agent_events ORDER BY id`).all() as any[];
  assert.equal(rows.length, 2);
  for (const row of rows) {
    assert.match(String(row.event_key), /^rehearsal:\d+:[0-9a-f-]{36}$/);
    assert.equal(Number(row.ticket_id), 0);
    assert.equal(row.project_id, 'rehearsal');
    assert.match(String(row.summary), /^REHEARSAL — closed-loop check/);
  }
  assert.match(String(rows[0].summary), /run 1/);
});

test('the session outcome routes are super-admin only and validate their input', async () => {
  const { env, sessionToken, request } = fixture();
  await sessionToken(ADMIN, 'ali');
  await sessionToken(CLIENT, 'client');
  await enqueueAgentEvent(env, { key: 'ticket:23:a', kind: 'request.created', ticketId: 23, projectId: 'a', summary: 'New request #23' });
  const claimed = await claimAgentEvents(env, { claimant: 'poller-a' });
  await briefAgentEvents(env, claimed.items.map((item) => item.id), claimed.claimToken!, 'session-23');

  assert.equal((await request(CLIENT, 'GET', '/admin/agent-events/session/session-23')).status, 403);
  assert.equal((await request(CLIENT, 'POST', '/admin/agent-events/session/session-23/outcome', { outcome: 'done' })).status, 403);
  const listed = await request(ADMIN, 'GET', '/admin/agent-events/session/session-23');
  assert.equal(listed.status, 200);
  assert.equal(((await listed.json()) as any).items.length, 1);

  assert.equal((await request(ADMIN, 'POST', '/admin/agent-events/session/session-23/outcome', { outcome: 'maybe' })).status, 400);
  assert.equal((await request(ADMIN, 'POST', '/admin/agent-events/session/session-23/outcome', { outcome: 'done', ids: ['x'] })).status, 400);
  const ok = await request(ADMIN, 'POST', '/admin/agent-events/session/session-23/outcome', { outcome: 'done', ids: claimed.items.map((item) => item.id) });
  assert.equal(ok.status, 200);
  assert.equal(((await ok.json()) as any).closed.length, 1);
});

test('a new portal request and its client reply enqueue attention events', async () => {
  const { sql, request, sessionToken } = fixture();
  await sessionToken(CLIENT, 'client');
  sql.prepare("INSERT INTO settings (key, value, updated_at) VALUES ('reviewBeforeStart', 'false', 1)").run();

  const created = await request(CLIENT, 'POST', '/portal/tickets', {
    title: 'Fix the mobile menu',
    body: 'The menu overlaps the heading on a phone.',
    projectId: 'a',
  });
  assert.equal(created.status, 201);
  const ticketId = Number(((await created.json()) as any).id);
  const createdEvent = sql.prepare(`SELECT kind, actor_kind, actor_id, ticket_id, project_id, summary FROM agent_events WHERE ticket_id = ? AND kind = 'request.created'`).get(ticketId) as any;
  assert.equal(createdEvent?.kind, 'request.created');
  assert.equal(createdEvent?.actor_kind, 'client');
  assert.equal(createdEvent?.actor_id, 'client');
  assert.equal(createdEvent?.project_id, 'a');
  assert.match(String(createdEvent?.summary), /^New request #\d+: Fix the mobile menu/);
  // With the review hold off, the request starts by itself.
  const autoEvent = sql.prepare(`SELECT kind, actor_kind FROM agent_events WHERE ticket_id = ? AND kind = 'request.approved'`).get(ticketId) as any;
  assert.equal(autoEvent?.kind, 'request.approved');
  assert.equal(autoEvent?.actor_kind, 'automation');

  const replied = await request(CLIENT, 'POST', `/portal/tickets/${ticketId}/messages`, { body: 'Any update?' });
  assert.equal(replied.status, 201);
  const replyEvent = sql.prepare(`SELECT kind, actor_kind, actor_id FROM agent_events WHERE ticket_id = ? AND kind = 'request.client_reply'`).get(ticketId) as any;
  assert.equal(replyEvent?.kind, 'request.client_reply');
  assert.equal(replyEvent?.actor_kind, 'client');
  assert.equal(replyEvent?.actor_id, 'client');
});

test('an admin approval writes a request.approved event through the portal route', async () => {
  const { sql, request, sessionToken } = fixture();
  await sessionToken(ADMIN, 'ali');
  sql.exec(`
    INSERT INTO tickets(id,user_id,project_id,title,status,kind,attention,created_at,updated_at)
      VALUES (1,'client','a','Fix the layout','new','client','auto',1,1);
    INSERT INTO ticket_messages(ticket_id,author,body,created_at) VALUES (1,'client','The menu overlaps the heading.',1);
  `);

  const res = await request(ADMIN, 'PATCH', '/admin/tickets/1', { status: 'approved' });
  assert.equal(res.status, 200);
  const event = sql.prepare(`SELECT kind, actor_kind, ticket_id, project_id, summary FROM agent_events WHERE ticket_id = 1`).get() as any;
  assert.equal(event?.kind, 'request.approved');
  assert.equal(event?.actor_kind, 'owner');
  assert.equal(event?.project_id, 'a');
  assert.match(String(event?.summary), /^Request #1 approved: Fix the layout/);
});

test('finishRun emits preview_ready or run_failed for the ticket', async () => {
  const { sql, env } = fixture();
  sql.exec(`
    INSERT INTO tickets(id,user_id,project_id,title,status,kind,attention,created_at,updated_at)
      VALUES (1,'client','a','Finish the menu','in_progress','client','checked',1,1);
    INSERT INTO ticket_runs(ticket_id,executor,status,started_at) VALUES (1,'test','running',1);
  `);
  const report = {
    ok: true, summary: 'changed the menu', branch: 'menu', commit: 'abc', sharedTo: null, sharedRef: '',
    diffStat: '1 file changed', diff: 'diff', costUsd: 0.01, executor: 'test', model: 'deepseek-v4.1-flash',
    sessionId: '', sessionDir: '', sessionLog: false, verify: null,
  } as any;
  const result = await (await import('../src/runs.ts')).finishRun(env, 1, report);
  assert.equal(result.ok, true);
  const event = sql.prepare(`SELECT kind, actor_kind, summary FROM agent_events WHERE ticket_id = 1 AND kind = 'request.preview_ready'`).get() as any;
  assert.equal(event?.kind, 'request.preview_ready');
  assert.equal(event?.actor_kind, 'automation');
  assert.match(String(event?.summary), /ready for review/);
});
