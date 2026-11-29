import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { hasVaultKey, openSecret, parseKeyRing, rewrapLegacySecrets, sealSecret } from '../src/vault.ts';
import { openProjectSecret, sealProjectSecret } from '../src/projectAccess.ts';
import { open as openToken, seal as sealToken } from '../src/cfaccess.ts';

const MASTER = 'k1:master-secret';
const SESSION = 'session-secret-1';

test('parseKeyRing reads a ring, a bare secret, and tolerates noise', () => {
  assert.deepEqual(parseKeyRing(undefined), []);
  assert.deepEqual(parseKeyRing(''), []);
  assert.deepEqual(parseKeyRing('  , ,'), []);
  assert.deepEqual(parseKeyRing('plainsecret'), [{ id: 'k1', secret: 'plainsecret' }]);
  assert.deepEqual(parseKeyRing('k2:newsecret,k1:oldsecret'), [
    { id: 'k2', secret: 'newsecret' },
    { id: 'k1', secret: 'oldsecret' },
  ]);
  // A secret may itself contain colons; only the first splits.
  assert.deepEqual(parseKeyRing('k1:a:b:c'), [{ id: 'k1', secret: 'a:b:c' }]);
  // Entries are trimmed; bad ids, blank secrets and repeats are dropped.
  assert.deepEqual(parseKeyRing(` k1 : first , ,bad id:x,k1:second,${'x'.repeat(33)}:s,k2: ,k9:`), [
    { id: 'k1', secret: 'first' },
  ]);
});

test('hasVaultKey sees the ring or the session fallback', () => {
  assert.equal(hasVaultKey({ SECRETS_MASTER_KEY: MASTER } as any), true);
  assert.equal(hasVaultKey({ SESSION_SECRET: SESSION } as any), true);
  assert.equal(hasVaultKey({ SESSION_SECRET: '   ' } as any), false);
  assert.equal(hasVaultKey({} as any), false);
});

test('v2 round-trips a project secret', async () => {
  const env = { SECRETS_MASTER_KEY: MASTER } as any;
  const sealed = await sealSecret(env, 'project-secret', 'proj-a', 'API_KEY', 'shh-secret');
  assert.match(sealed, /^v2\.k1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
  const opened = await openSecret(env, 'project-secret', 'proj-a', 'API_KEY', sealed);
  assert.deepEqual(opened, { plaintext: 'shh-secret', keyId: 'k1', version: 'v2', needsRewrap: false });
});

test('v2 round-trips an oauth token', async () => {
  const env = { SECRETS_MASTER_KEY: MASTER } as any;
  const sealed = await sealSecret(env, 'oauth-token', 'user-9', 'conn-4', 'cf-token-value');
  assert.match(sealed, /^v2\.k1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
  const opened = await openSecret(env, 'oauth-token', 'user-9', 'conn-4', sealed);
  assert.deepEqual(opened, { plaintext: 'cf-token-value', keyId: 'k1', version: 'v2', needsRewrap: false });
});

test('rotating SESSION_SECRET does not break v2 secrets', async () => {
  const env = { SECRETS_MASTER_KEY: MASTER, SESSION_SECRET: 'before' } as any;
  const sealed = await sealSecret(env, 'oauth-token', 'user-9', 'conn-4', 'cf-token');
  const rotated = await openSecret({ SECRETS_MASTER_KEY: MASTER, SESSION_SECRET: 'after' } as any, 'oauth-token', 'user-9', 'conn-4', sealed);
  assert.equal(rotated.plaintext, 'cf-token');
  const gone = await openSecret({ SECRETS_MASTER_KEY: MASTER } as any, 'oauth-token', 'user-9', 'conn-4', sealed);
  assert.equal(gone.plaintext, 'cf-token');
});

test('key ring rotation opens old keys flagged for rewrap and re-seals under the new writer', async () => {
  const old = { SECRETS_MASTER_KEY: 'k1:first' } as any;
  const sealed = await sealSecret(old, 'project-secret', 'p', 'n', 'value');
  const rotated = { SECRETS_MASTER_KEY: 'k2:second,k1:first' } as any;
  const opened = await openSecret(rotated, 'project-secret', 'p', 'n', sealed);
  assert.deepEqual(opened, { plaintext: 'value', keyId: 'k1', version: 'v2', needsRewrap: true });
  const resealed = await sealSecret(rotated, 'project-secret', 'p', 'n', opened.plaintext);
  assert.match(resealed, /^v2\.k2\./);
  const re = await openSecret(rotated, 'project-secret', 'p', 'n', resealed);
  assert.equal(re.plaintext, 'value');
  assert.equal(re.keyId, 'k2');
  assert.equal(re.needsRewrap, false);
});

test('cross-owner, cross-name and cross-scope opens fail', async () => {
  const env = { SECRETS_MASTER_KEY: MASTER } as any;
  const sealed = await sealSecret(env, 'project-secret', 'proj-a', 'NAME', 'v');
  await assert.rejects(openSecret(env, 'project-secret', 'proj-b', 'NAME', sealed));
  await assert.rejects(openSecret(env, 'project-secret', 'proj-a', 'OTHER', sealed));
  await assert.rejects(openSecret(env, 'oauth-token', 'proj-a', 'NAME', sealed));
  // A key id the ring does not hold never opens.
  await assert.rejects(openSecret(env, 'project-secret', 'proj-a', 'NAME', sealed.replace('v2.k1.', 'v2.k9.')));
});

test('legacy v1 project secrets still open, flag for rewrap under a ring, and migrate to v2', async () => {
  const legacy = { SESSION_SECRET: 'legacy-session' } as any;
  const sealed = await sealProjectSecret(legacy, 'proj-x', 'DB_PASS', 'p@ss');
  assert.match(sealed, /^v1\./);
  const opened = await openSecret(legacy, 'project-secret', 'proj-x', 'DB_PASS', sealed);
  assert.deepEqual(opened, { plaintext: 'p@ss', keyId: 'legacy-session', version: 'v1-legacy', needsRewrap: false });
  const withRing = { SESSION_SECRET: 'legacy-session', SECRETS_MASTER_KEY: MASTER } as any;
  const flagged = await openSecret(withRing, 'project-secret', 'proj-x', 'DB_PASS', sealed);
  assert.equal(flagged.plaintext, 'p@ss');
  assert.equal(flagged.needsRewrap, true);
  // Rewrapping moves the row to v2 and drops the SESSION_SECRET dependency.
  const resealed = await sealSecret(withRing, 'project-secret', 'proj-x', 'DB_PASS', flagged.plaintext);
  assert.match(resealed, /^v2\.k1\./);
  const migrated = await openSecret({ SECRETS_MASTER_KEY: MASTER } as any, 'project-secret', 'proj-x', 'DB_PASS', resealed);
  assert.equal(migrated.plaintext, 'p@ss');
});

test('legacy cfaccess tokens still open, flag for rewrap under a ring, and migrate to v2', async () => {
  const legacy = { SESSION_SECRET: 'legacy-session' } as any;
  const sealed = await sealToken(legacy, 'cf-access-token');
  assert.equal(sealed.split('.').length, 2);
  const withRing = { SESSION_SECRET: 'legacy-session', SECRETS_MASTER_KEY: MASTER } as any;
  const opened = await openSecret(withRing, 'oauth-token', 'user-9', 'conn-4', sealed);
  assert.deepEqual(opened, { plaintext: 'cf-access-token', keyId: 'legacy-session', version: 'cfaccess-legacy', needsRewrap: true });
  const noRing = await openSecret(legacy, 'oauth-token', 'user-9', 'conn-4', sealed);
  assert.equal(noRing.needsRewrap, false);
  const resealed = await sealSecret(withRing, 'oauth-token', 'user-9', 'conn-4', opened.plaintext);
  assert.match(resealed, /^v2\.k1\./);
  const migrated = await openSecret({ SECRETS_MASTER_KEY: MASTER } as any, 'oauth-token', 'user-9', 'conn-4', resealed);
  assert.equal(migrated.plaintext, 'cf-access-token');
});

test('without a ring the vault writes byte-compatible legacy formats', async () => {
  const env = { SESSION_SECRET: SESSION } as any;
  const sealed = await sealSecret(env, 'project-secret', 'p', 'n', 'v');
  assert.match(sealed, /^v1\./);
  assert.equal(await openProjectSecret(env, 'p', 'n', sealed), 'v');
  const tok = await sealSecret(env, 'oauth-token', 'u', 't', 'tok');
  assert.equal(tok.split('.').length, 2);
  assert.equal(await openToken(env, tok), 'tok');
});

test('missing keys and malformed input reject cleanly', async () => {
  await assert.rejects(sealSecret({} as any, 'project-secret', 'p', 'n', 'v'), /Vault encryption key is unavailable/);
  const sealed = await sealSecret({ SECRETS_MASTER_KEY: MASTER } as any, 'oauth-token', 'u', 't', 'v');
  await assert.rejects(openSecret({ SECRETS_MASTER_KEY: 'k2:other' } as any, 'oauth-token', 'u', 't', sealed));
  await assert.rejects(openSecret({} as any, 'oauth-token', 'u', 't', sealed));
  await assert.rejects(openSecret({ SESSION_SECRET: SESSION } as any, 'project-secret', 'p', 'n', 'not-sealed'), /Invalid sealed secret/);
  await assert.rejects(openSecret({ SESSION_SECRET: SESSION } as any, 'project-secret', 'p', 'n', 'v2.k1.only2'), /Invalid sealed secret/);
  const legacy = await sealProjectSecret({ SESSION_SECRET: SESSION } as any, 'p', 'n', 'v');
  await assert.rejects(openSecret({} as any, 'project-secret', 'p', 'n', legacy), /Vault encryption key is unavailable/);
  // A v1 blob is never an oauth token, and a token blob is never a project secret.
  await assert.rejects(openSecret({ SESSION_SECRET: SESSION } as any, 'oauth-token', 'p', 'n', legacy), /Invalid sealed secret/);
  const tok = await sealToken({ SESSION_SECRET: SESSION } as any, 'x');
  await assert.rejects(openSecret({ SESSION_SECRET: SESSION } as any, 'project-secret', 'p', 'n', tok), /Invalid sealed secret/);
});

function vaultDbFixture() {
  const sql = new DatabaseSync(':memory:');
  sql.exec(`
    CREATE TABLE project_secrets (
      project_id TEXT NOT NULL,
      name TEXT NOT NULL,
      value_enc TEXT NOT NULL,
      updated_by TEXT,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (project_id, name)
    );
    CREATE TABLE cloudflare_connections (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id TEXT NOT NULL,
      accounts TEXT NOT NULL DEFAULT '[]',
      scopes TEXT NOT NULL DEFAULT '',
      access_enc TEXT NOT NULL,
      refresh_enc TEXT,
      expires_at INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      revoked_at INTEGER
    );
  `);
  const DB = {
    prepare(query: string) {
      let values: unknown[] = [];
      const stmt = {
        bind(...args: unknown[]) { values = args; return stmt; },
        async first() { return sql.prepare(query).get(...(values as never[])) ?? null; },
        async all() { return { results: sql.prepare(query).all(...(values as never[])) }; },
        async run() {
          const result = sql.prepare(query).run(...(values as never[]));
          return { meta: { changes: Number(result.changes), last_row_id: Number(result.lastInsertRowid) } };
        },
      };
      return stmt;
    },
  };
  return { sql, DB: DB as any };
}

test('rewrapLegacySecrets bulk-reseals legacy rows, keeps current rows, and counts failures per ciphertext', async () => {
  const { sql, DB } = vaultDbFixture();
  const legacyEnv = { SESSION_SECRET: 'legacy-session' } as any;
  const scanEnv = { DB, SESSION_SECRET: 'legacy-session', SECRETS_MASTER_KEY: 'k2:new-master' } as any;
  const currentEnv = { SECRETS_MASTER_KEY: 'k2:new-master' } as any;

  const legacyProject = await sealProjectSecret(legacyEnv, 'proj-a', 'API_KEY', 'project-plaintext');
  const currentProject = await sealSecret(currentEnv, 'project-secret', 'proj-a', 'CURRENT_KEY', 'already-current');
  const legacyAccess = await sealToken(legacyEnv, 'legacy-access');
  const currentRefresh = await sealToken(currentEnv, 'current-refresh');

  sql.prepare(`INSERT INTO project_secrets(project_id,name,value_enc,updated_at) VALUES (?,?,?,1)`).run('proj-a', 'API_KEY', legacyProject);
  sql.prepare(`INSERT INTO project_secrets(project_id,name,value_enc,updated_at) VALUES (?,?,?,1)`).run('proj-a', 'CURRENT_KEY', currentProject);
  sql.prepare(
    `INSERT INTO cloudflare_connections(user_id,access_enc,refresh_enc,created_at,updated_at) VALUES (?,?,?,1,1)`,
  ).run('owner-a', legacyAccess, currentRefresh);
  sql.prepare(
    `INSERT INTO cloudflare_connections(user_id,access_enc,refresh_enc,created_at,updated_at) VALUES (?,?,NULL,1,1)`,
  ).run('owner-b', 'not-a-sealed-secret');

  const report = await rewrapLegacySecrets(DB, scanEnv);
  assert.deepEqual(report, { scanned: 5, rewrapped: 2, alreadyCurrent: 2, failed: 1 });

  const project = sql.prepare(`SELECT value_enc FROM project_secrets WHERE project_id = 'proj-a' AND name = 'API_KEY'`).get() as any;
  assert.match(project.value_enc, /^v2\.k2\./);
  const openedProject = await openSecret(currentEnv, 'project-secret', 'proj-a', 'API_KEY', project.value_enc);
  assert.equal(openedProject.plaintext, 'project-plaintext');

  const connection = sql.prepare(`SELECT access_enc, refresh_enc FROM cloudflare_connections WHERE user_id = 'owner-a'`).get() as any;
  assert.match(connection.access_enc, /^v2\.k2\./);
  assert.match(connection.refresh_enc, /^v2\.k2\./);
  const openedAccess = await openSecret(currentEnv, 'oauth-token', 'global', 'cloudflare', connection.access_enc);
  assert.equal(openedAccess.plaintext, 'legacy-access');

  const second = await rewrapLegacySecrets(DB, scanEnv);
  assert.deepEqual(second, { scanned: 5, rewrapped: 0, alreadyCurrent: 4, failed: 1 });
});

test('rewrapLegacySecrets requires an active SECRETS_MASTER_KEY ring', async () => {
  const { DB } = vaultDbFixture();
  await assert.rejects(rewrapLegacySecrets(DB, { DB, SESSION_SECRET: SESSION } as any), /SECRETS_MASTER_KEY key ring is required/);
});
