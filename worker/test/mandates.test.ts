import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mandateHistory, reviseMandate, type MandateInput } from '../src/mandates.ts';
import { responsibilityDb } from './lib/responsibility-db.ts';

function makeEnv() {
  const fixture = responsibilityDb();
  fixture.db.exec(`INSERT INTO users(id,email,role,created_at,verified_at) VALUES
      ('owner','owner@example.com','client',1,1),
      ('other','other@example.com','client',1,1);
    INSERT INTO projects(id,slug,name,created_at,owner_user_id) VALUES
      ('p1','p1','One',1,'owner'),
      ('p2','p2','Two',1,'other');`);
  return fixture;
}

function draft(overrides: Partial<MandateInput> = {}): MandateInput {
  return {
    scope: 'Ship and run the site',
    exclusions: 'Hosting bills stay with the client',
    authority: 'Publish previews',
    handover: 'Weekly notes',
    status: 'draft',
    ...overrides,
  };
}

test('appends versions and returns history newest first', async () => {
  const { env } = makeEnv();
  const v1 = await reviseMandate(env, 'p1', 'owner', 0, draft());
  assert.equal(v1?.version, 1);
  assert.equal(v1?.projectId, 'p1');
  assert.equal(v1?.ownerId, 'owner');
  assert.equal(v1?.status, 'draft');
  assert.ok((v1?.createdAt ?? 0) > 0);

  const v2 = await reviseMandate(env, 'p1', 'owner', 1, draft({ scope: 'Ship, run and improve' }));
  assert.equal(v2?.version, 2);

  const history = await mandateHistory(env, 'p1');
  assert.deepEqual(history.map((m) => m.version), [2, 1]);
  assert.equal(history[0].scope, 'Ship, run and improve');
  // The first version was never rewritten.
  assert.equal(history[1].scope, 'Ship and run the site');
  assert.deepEqual(await mandateHistory(env, 'missing'), []);
});

test('a stale expected version writes nothing', async () => {
  const { env } = makeEnv();
  assert.equal(await reviseMandate(env, 'p1', 'owner', 1, draft()), null); // nothing exists yet
  await reviseMandate(env, 'p1', 'owner', 0, draft());
  assert.equal(await reviseMandate(env, 'p1', 'owner', 0, draft({ scope: 'Second' })), null);
  assert.equal(await reviseMandate(env, 'p1', 'owner', 7, draft({ scope: 'Future' })), null);
  const history = await mandateHistory(env, 'p1');
  assert.equal(history.length, 1);
  assert.equal(history[0].scope, 'Ship and run the site');
});

test('only the project owner may revise', async () => {
  const { env } = makeEnv();
  assert.equal(await reviseMandate(env, 'p1', 'other', 0, draft()), null);
  assert.equal(await reviseMandate(env, 'p2', 'owner', 0, draft()), null);
  assert.equal(await reviseMandate(env, 'missing', 'owner', 0, draft()), null);
  assert.equal((await mandateHistory(env, 'p1')).length, 0);

  assert.ok(await reviseMandate(env, 'p2', 'other', 0, draft()));
  assert.equal((await mandateHistory(env, 'p2')).length, 1);
});

test('revocation is terminal and there is no activation', async () => {
  const { env } = makeEnv();
  assert.equal(await reviseMandate(env, 'p1', 'owner', 0, draft({ status: 'revoked' })), null);
  assert.equal((await mandateHistory(env, 'p1')).length, 0);
  await reviseMandate(env, 'p1', 'owner', 0, draft());
  const revoked = await reviseMandate(env, 'p1', 'owner', 1, draft({ status: 'revoked' }));
  assert.equal(revoked?.status, 'revoked');

  assert.equal(await reviseMandate(env, 'p1', 'owner', 2, draft({ scope: 'Revived' })), null);
  assert.equal(await reviseMandate(env, 'p1', 'owner', 2, draft({ status: 'revoked' })), null);
  const history = await mandateHistory(env, 'p1');
  assert.deepEqual(history.map((m) => m.version), [2, 1]);
  assert.equal(history[0].status, 'revoked');

  await assert.rejects(
    () => reviseMandate(env, 'p1', 'owner', 0, draft({ status: 'active' as never })),
    /invalid_status/,
  );
});

test('rejects empty, oversized and out-of-range fields', async () => {
  const { env } = makeEnv();
  await assert.rejects(() => reviseMandate(env, 'p1', 'owner', 0, draft({ scope: '   ' })), /invalid_scope/);
  await assert.rejects(() => reviseMandate(env, 'p1', 'owner', 0, draft({ exclusions: '' })), /invalid_exclusions/);
  await assert.rejects(
    () => reviseMandate(env, 'p1', 'owner', 0, draft({ authority: 'x'.repeat(4001) })),
    /invalid_authority/,
  );
  await assert.rejects(
    () => reviseMandate(env, 'p1', 'owner', 0, draft({ handover: 'x'.repeat(4001) })),
    /invalid_handover/,
  );
  await assert.rejects(() => reviseMandate(env, 'p1', 'owner', -1, draft()), /invalid_expected_version/);
  await assert.rejects(() => reviseMandate(env, 'p1', 'owner', 1.5, draft()), /invalid_expected_version/);
  assert.equal((await mandateHistory(env, 'p1')).length, 0);
});

test('stored versions cannot be updated in place', async () => {
  const { env, db } = makeEnv();
  await reviseMandate(env, 'p1', 'owner', 0, draft());
  assert.throws(() => db.prepare("UPDATE project_mandates SET scope = 'rewritten'").run(), /immutable/);
});
