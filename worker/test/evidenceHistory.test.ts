import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { assessmentHistory, captureAssessment } from '../src/evidenceHistory.ts';
import { websiteAssessment } from '../src/websiteAssessment.ts';
import { responsibilityDb } from './lib/responsibility-db.ts';

function makeEnv() {
  return responsibilityDb();
}

function seedProject(db: DatabaseSync, id: string): void {
  db.prepare('INSERT INTO projects (id, slug, name, created_at) VALUES (?, ?, ?, ?)').run(id, id, id, 1000);
}

const count = (db: DatabaseSync): number =>
  (db.prepare('SELECT COUNT(*) AS n FROM assessment_history').get() as { n: number }).n;

test('repeat captures append a snapshot each, newest first, with the actor', async () => {
  const { env, db } = makeEnv();
  seedProject(db, 'p1');

  const first = await captureAssessment(env, 'p1', 'alice');
  const second = await captureAssessment(env, 'p1', 'bob');
  assert.ok(first && second);
  assert.equal(first.projectId, 'p1');
  assert.equal(first.actorId, 'alice');
  assert.ok(first.capturedAt > 0);
  assert.equal(first.capturedAt, first.assessment.assessedAt);
  assert.equal(count(db), 2);

  const history = await assessmentHistory(env, 'p1');
  assert.equal(history.length, 2);
  assert.deepEqual(history.map((h) => h.actorId), ['bob', 'alice']);
  assert.ok(history[0].id > history[1].id);
  assert.deepEqual(history[1].assessment, first.assessment);
  assert.equal(history[0].assessment.projectId, 'p1');
});

test('a missing project records nothing', async () => {
  const { env, db } = makeEnv();
  assert.equal(await captureAssessment(env, 'nope', 'alice'), null);
  assert.equal(count(db), 0);
  assert.deepEqual(await assessmentHistory(env, 'nope'), []);
});

test('history is isolated per project', async () => {
  const { env, db } = makeEnv();
  seedProject(db, 'p1');
  seedProject(db, 'p2');
  await captureAssessment(env, 'p1', 'alice');
  await captureAssessment(env, 'p1', 'alice');
  await captureAssessment(env, 'p2', 'bob');

  const one = await assessmentHistory(env, 'p1');
  const two = await assessmentHistory(env, 'p2');
  assert.deepEqual(one.map((h) => h.projectId), ['p1', 'p1']);
  assert.deepEqual(two.map((h) => h.actorId), ['bob']);
});

test('reading the assessment never writes history', async () => {
  const { env, db } = makeEnv();
  seedProject(db, 'p1');
  const assessment = await websiteAssessment(env, 'p1');
  assert.ok(assessment);
  assert.equal(count(db), 0);
  assert.deepEqual(await assessmentHistory(env, 'p1'), []);
});

test('history keeps only the latest 20 captures', async () => {
  const { env, db } = makeEnv();
  seedProject(db, 'p1');
  const ids: number[] = [];
  for (let i = 0; i < 21; i += 1) ids.push((await captureAssessment(env, 'p1', 'alice'))!.id);

  const history = await assessmentHistory(env, 'p1');
  assert.equal(history.length, 20);
  assert.equal(history[0].id, ids[20]);
  assert.equal(history[19].id, ids[1]);
  assert.equal(count(db), 21);
});
