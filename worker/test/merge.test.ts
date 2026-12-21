/*
 * Merging tickets: several small requests on one project become one ticket
 * that runs once; the merged ones close and point at it.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import { mergeTickets } from '../src/merge.ts';
import { fileResponse, fileViewUrl, verifyFileView, withFiles } from '../src/files.ts';

function fixture() {
  const sql = new DatabaseSync(':memory:');
  for (const file of readdirSync(new URL('../migrations/', import.meta.url)).filter((f) => f.endsWith('.sql')).sort()) {
    sql.exec(readFileSync(new URL(`../migrations/${file}`, import.meta.url), 'utf8'));
  }
  const stmt = (query: string) => {
    let values: any[] = [];
    const s = {
      bind(...args: any[]) { values = args; return s; },
      async first() { return sql.prepare(query).get(...values) ?? null; },
      async all() { return { results: sql.prepare(query).all(...values) }; },
      async run() { const r = sql.prepare(query).run(...values); return { meta: { changes: Number(r.changes) } }; },
    };
    return s;
  };
  const objects = new Map<string, Uint8Array>();
  const FILES = {
    async put(key: string, data: ArrayBuffer) { objects.set(key, new Uint8Array(data)); },
    async get(key: string) {
      const bytes = objects.get(key);
      return bytes ? { body: bytes, size: bytes.length, async arrayBuffer() { return bytes.slice().buffer; } } : null;
    },
  };
  const DB = { prepare: stmt, async batch(list: any[]) { for (const s of list) await s.run(); } };
  const env = { DB, FILES, SESSION_SECRET: 'test-secret' } as any;
  sql.exec(`INSERT INTO users(id,email,role,created_at,verified_at) VALUES ('u','u@example.com','client',1,1);
    INSERT INTO projects(id,slug,name,created_at,owner_user_id) VALUES ('p','app','App',1,'u'), ('q','other','Other',1,'u');`);
  const ticket = (id: number, project: string, status: string, title: string) =>
    sql.prepare(`INSERT INTO tickets(id,user_id,project_id,title,status,kind,created_at,updated_at) VALUES (?,?,?,?,?,'client',1,1)`).run(id, 'u', project, title, status);
  return { sql, env, objects, ticket };
}

test('merging copies each request into the target, closes it there, and can approve the target', async () => {
  const f = fixture();
  f.ticket(1, 'p', 'review', 'Save button');
  f.ticket(2, 'p', 'new', 'Edit documents');
  f.ticket(3, 'p', 'in_progress', 'Running one');
  f.ticket(4, 'q', 'new', 'Other project');
  const m = f.sql.prepare(`INSERT INTO ticket_messages(ticket_id,author,body,internal,created_at) VALUES (2,'client','Cannot edit after saving',0,1)`).run();
  f.sql.prepare(`INSERT INTO ticket_files(id,ticket_id,message_id,name,type,size,created_at) VALUES ('aaaaaaaaaaaaaaaaaaaaaaaa',2,?,'shot.png','image/png',3,1)`).run(Number(m.lastInsertRowid));
  f.objects.set('tickets/2/aaaaaaaaaaaaaaaaaaaaaaaa', new Uint8Array([1, 2, 3]));

  const result = await mergeTickets(f.env, 1, [2, 3, 4, 1, 99], { run: true });
  assert.ok(result.ok);
  if (!result.ok) return;
  assert.deepEqual(result.merged, [2]);
  assert.deepEqual(result.skipped.map((s) => s.id), [3, 4, 1, 99]);
  assert.equal(result.approved, true);

  const target = f.sql.prepare('SELECT status FROM tickets WHERE id = 1').get() as any;
  assert.equal(target.status, 'approved');
  const copied = f.sql.prepare(`SELECT id, author, body, internal FROM ticket_messages WHERE ticket_id = 1 AND body LIKE '[#2]%'`).get() as any;
  assert.equal(copied.author, 'client', 'a client’s words stay untrusted request text');
  assert.equal(copied.internal, 1, 'another client’s words stay private on the target');
  const files = f.sql.prepare('SELECT name FROM ticket_files WHERE ticket_id = 1 AND message_id = ?').all(copied.id) as any[];
  assert.deepEqual(files.map((x) => x.name), ['shot.png']);

  const closed = f.sql.prepare('SELECT status, merged_into FROM tickets WHERE id = 2').get() as any;
  assert.deepEqual([closed.status, closed.merged_into], ['done', 1]);
  assert.equal((f.sql.prepare('SELECT status FROM tickets WHERE id = 3').get() as any).status, 'in_progress', 'a running ticket is left alone');
});

test('a merged or running target is refused', async () => {
  const f = fixture();
  f.ticket(1, 'p', 'in_progress', 'Busy');
  f.ticket(2, 'p', 'new', 'x');
  assert.deepEqual(await mergeTickets(f.env, 1, [2]), { ok: false, error: 'target_running' });
});

test('pictures get a signed in-place URL that only opens that file', async () => {
  const f = fixture();
  f.ticket(1, 'p', 'new', 'x');
  f.sql.prepare(`INSERT INTO ticket_messages(id,ticket_id,author,body,internal,created_at) VALUES (5,1,'client','see',0,1)`).run();
  f.sql.prepare(`INSERT INTO ticket_files(id,ticket_id,message_id,name,type,size,created_at) VALUES
    ('bbbbbbbbbbbbbbbbbbbbbbbb',1,5,'a.png','image/png',3,1), ('cccccccccccccccccccccccc',1,5,'a.pdf','application/pdf',3,1)`).run();
  f.objects.set('tickets/1/bbbbbbbbbbbbbbbbbbbbbbbb', new Uint8Array([1, 2, 3]));
  const [message] = await withFiles(f.env, 1, [{ id: 5 }], false, 'https://site.test');
  const [png, pdf] = message.files;
  assert.match(String(png.view), /^https:\/\/site\.test\/api\/file\/1\/b{24}\?t=/);
  assert.equal(pdf.view, undefined, 'a PDF is downloaded, never shown in place');
  const token = new URL(png.view!).searchParams.get('t')!;
  assert.ok(await verifyFileView(f.env, 1, 'bbbbbbbbbbbbbbbbbbbbbbbb', token));
  assert.ok(!(await verifyFileView(f.env, 1, 'cccccccccccccccccccccccc', token)), 'the token is for one file');
  const res = await fileResponse(f.env, 1, 'bbbbbbbbbbbbbbbbbbbbbbbb', true, {}, true);
  assert.match(String(res?.headers.get('content-disposition')), /^inline/);
  assert.equal(await fileResponse(f.env, 1, 'cccccccccccccccccccccccc', true, {}, true), null);
  assert.ok((await fileViewUrl(f.env, 'https://x', 1, 'bbbbbbbbbbbbbbbbbbbbbbbb')).startsWith('https://x/api/file/1/'));
});

test('approving a merge puts one approval on the attention lane, keyed by the merge', async () => {
  const f = fixture();
  f.ticket(11, 'p', 'review', 'Target request');
  f.ticket(12, 'p', 'new', 'Folded request');
  const result = await mergeTickets(f.env, 11, [12], { run: true });
  assert.equal(result.approved, true);
  const rows = f.sql.prepare('SELECT event_key, kind, ticket_id, actor_kind FROM agent_events').all() as any[];
  assert.equal(rows.length, 1);
  assert.equal(rows[0].kind, 'request.approved');
  assert.equal(Number(rows[0].ticket_id), 11);
  assert.equal(rows[0].actor_kind, 'automation');
  assert.equal(String(rows[0].event_key), 'ticket:11:approved:merge:12');
});

test('a merge that folds in nothing does not report an approval', async () => {
  const f = fixture();
  f.ticket(21, 'p', 'review', 'Target request');
  const result = await mergeTickets(f.env, 21, [], { run: true });
  // Nothing folded in: no status change, so nothing to report on the lane.
  assert.notEqual(result.approved, true);
  assert.equal((f.sql.prepare('SELECT count(*) AS n FROM agent_events').get() as any).n, 0);
  assert.equal((f.sql.prepare('SELECT status FROM tickets WHERE id = 21').get() as any).status, 'review');
});
