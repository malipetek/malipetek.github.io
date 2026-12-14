import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createObjective, measureObjective, listObjectives } from '../src/objectives.ts';
import { responsibilityDb } from './lib/responsibility-db.ts';

function seedUser(db: DatabaseSync, id: string): void {
  db.prepare('INSERT INTO users (id, email, role, created_at) VALUES (?, ?, ?, ?)')
    .run(id, `${id}@example.com`, 'client', 1);
}

function seedProject(db: DatabaseSync, id: string, ownerId: string | null): void {
  db.prepare('INSERT INTO projects (id, slug, name, created_at, owner_user_id) VALUES (?, ?, ?, ?, ?)')
    .run(id, id, id, 1, ownerId);
}

function count(db: DatabaseSync, table: string): number {
  return (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
}

test('createObjective requires one owner across every project and leaves nothing on refusal', async () => {
  const { env, db } = responsibilityDb();
  seedUser(db, 'u1');
  seedUser(db, 'u2');
  seedProject(db, 'p1', 'u1');
  seedProject(db, 'p2', 'u2');

  await assert.rejects(
    createObjective(env, 'u1', ['p1', 'p2'], 'Ship it', 'tickets', 10),
    /every project must belong to the owner/,
  );
  assert.equal(count(db, 'objectives'), 0);
});

test('createObjective stores sorted unique ids and list reports projects plus the latest measurement', async () => {
  const { env, db } = responsibilityDb();
  seedUser(db, 'u1');
  seedProject(db, 'p1', 'u1');
  seedProject(db, 'p2', 'u1');

  const id = await createObjective(env, 'u1', ['p2', 'p1', 'p2'], 'Ship it', 'tickets', 10);
  assert.equal(
    (db.prepare('SELECT project_ids FROM objectives WHERE id = ?').get(id) as { project_ids: string }).project_ids,
    '["p1","p2"]',
  );
  await measureObjective(env, 'u1', id, 2);
  await measureObjective(env, 'u1', id, 7.5);

  const objectives = await listObjectives(env, 'u1');
  assert.equal(objectives.length, 1);
  assert.equal(objectives[0].id, id);
  assert.deepEqual(objectives[0].projects, ['p1', 'p2']);
  assert.equal(objectives[0].target, 10);
  assert.equal(objectives[0].latestMeasurement?.value, 7.5);
  assert.equal(count(db, 'objective_measurements'), 2);
  assert.deepEqual(await listObjectives(env, 'u2'), []);
});

test('revoked ownership blocks measurement and hides the objective', async () => {
  const { env, db } = responsibilityDb();
  seedUser(db, 'u1');
  seedProject(db, 'p1', 'u1');
  const id = await createObjective(env, 'u1', ['p1'], 'Ship it', 'tickets', 10);

  db.prepare(`UPDATE projects SET owner_user_id = NULL WHERE id = 'p1'`).run();
  await assert.rejects(measureObjective(env, 'u1', id, 3), /ownership revoked/);
  assert.equal(count(db, 'objective_measurements'), 0);
  assert.deepEqual(await listObjectives(env, 'u1'), []);

  seedUser(db, 'u2');
  db.prepare(`UPDATE projects SET owner_user_id = 'u2' WHERE id = 'p1'`).run();
  await assert.rejects(measureObjective(env, 'u2', id, 3), /ownership revoked/);
});

test('deleting one project hides the entire objective set', async () => {
  const { env, db } = responsibilityDb();
  seedUser(db, 'u1');
  seedProject(db, 'p1', 'u1');
  seedProject(db, 'p2', 'u1');
  const id = await createObjective(env, 'u1', ['p1', 'p2'], 'Ship it', 'tickets', 10);
  await measureObjective(env, 'u1', id, 4);
  assert.equal((await listObjectives(env, 'u1')).length, 1);

  db.prepare(`DELETE FROM projects WHERE id = 'p2'`).run();
  assert.deepEqual(await listObjectives(env, 'u1'), []);
  await assert.rejects(measureObjective(env, 'u1', id, 5), /ownership revoked/);
});

test('objective inputs, values and targets stay bounded and finite', async () => {
  const { env, db } = responsibilityDb();
  seedUser(db, 'u1');
  seedProject(db, 'p1', 'u1');

  for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
    await assert.rejects(createObjective(env, 'u1', ['p1'], 'Ship it', 'tickets', bad), /finite/);
  }
  await assert.rejects(createObjective(env, 'u1', [], 'Ship it', 'tickets', 10), /1\.\.50/);
  await assert.rejects(
    createObjective(env, 'u1', Array.from({ length: 51 }, (_, i) => `p${i}`), 'Ship it', 'tickets', 10),
    /1\.\.50/,
  );
  const id = await createObjective(env, 'u1', ['p1'], 'Ship it', 'tickets', 10);
  for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
    await assert.rejects(measureObjective(env, 'u1', id, bad), /finite/);
  }
  assert.equal(count(db, 'objectives'), 1);
  assert.equal(count(db, 'objective_measurements'), 0);

  await measureObjective(env, 'u1', id, -4.25);
  assert.equal((await listObjectives(env, 'u1'))[0].latestMeasurement?.value, -4.25);
});
