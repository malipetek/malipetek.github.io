import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { listInterventions, recordIntervention } from '../src/interventions.ts';
import { responsibilityDb } from './lib/responsibility-db.ts';

function makeEnv() {
  return responsibilityDb();
}

function seed(db: DatabaseSync): void {
  db.exec(`
    INSERT INTO users (id, email, created_at) VALUES ('u1', 'a@x.test', 1), ('u2', 'b@x.test', 1);
    INSERT INTO projects (id, slug, name, created_at) VALUES ('p1', 'p1', 'P1', 1), ('p2', 'p2', 'P2', 1);
    INSERT INTO tickets (id, user_id, project_id, title, created_at, updated_at)
      VALUES (1, 'u1', 'p1', 'One', 1, 1), (2, 'u1', 'p2', 'Two', 1, 1), (3, 'u2', 'p1', 'Three', 1, 1);
  `);
}

test('recordIntervention refuses a ticket owned by another project', async () => {
  const { env, db } = makeEnv();
  seed(db);

  assert.equal(await recordIntervention(env, 'p1', 'u1', 2, 'retry'), false);
  assert.equal(await recordIntervention(env, 'p1', 'u1', 99, 'retry'), false);
  const count = db.prepare('SELECT COUNT(*) AS n FROM interventions').get() as { n: number };
  assert.equal(count.n, 0);
});

test('listInterventions returns the project rows newest first, capped at 50', async () => {
  const { env, db } = makeEnv();
  seed(db);

  assert.equal(await recordIntervention(env, 'p1', 'u1', 1, 'retry'), true);
  assert.equal(await recordIntervention(env, 'p1', 'u1', 1, 'handoff'), true);
  assert.equal(await recordIntervention(env, 'p1', 'u2', 3, 'unblock'), true);

  const rows = await listInterventions(env, 'p1');
  assert.deepEqual(
    rows.map((r) => [r.ticketId, r.kind, r.actorId]),
    [
      [3, 'unblock', 'u2'],
      [1, 'handoff', 'u1'],
      [1, 'retry', 'u1'],
    ],
  );
  assert.ok(rows.every((r) => Number.isInteger(r.createdAt) && r.createdAt > 1_700_000_000));
  assert.deepEqual(await listInterventions(env, 'p2'), []);

  for (let i = 0; i < 55; i += 1) {
    assert.equal(await recordIntervention(env, 'p1', 'u1', 1, 'retry'), true);
  }
  const capped = await listInterventions(env, 'p1');
  assert.equal(capped.length, 50);
  assert.equal(capped[0].id, 58);
});

test('kind is a closed set: the table rejects free text', () => {
  const { db } = makeEnv();
  seed(db);
  assert.throws(() =>
    db
      .prepare(
        `INSERT INTO interventions (project_id, ticket_id, actor_id, kind, created_at)
         VALUES ('p1', 1, 'u1', 'note', 1)`,
      )
      .run(),
  );
});
