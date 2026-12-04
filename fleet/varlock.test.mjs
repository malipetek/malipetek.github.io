import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { run, runEnv } from './executors.mjs';
import {
  buildSchemaText,
  createCredentialGuard,
  extractGuardLines,
  resolveSensitiveNames,
  resolveVarlockBin,
} from './varlock.mjs';

const LEZIZ_CREDENTIALS = {
  env: {
    EXPO_TOKEN: 'expo_live_leziz_secret_9876543210',
    ASC_KEY_ID: 'AB12CD34EF',
    ASC_PRIVATE_KEY: [
      '-----BEGIN PRIVATE KEY-----',
      'MIGTAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBHkwdwIBAQQgLEZIZ_FAKE_PEM_BODY_0123456789',
      '-----END PRIVATE KEY-----',
    ].join('\n'),
    APPLE_TEAM_ID: 'TEAM123456',
    GOOGLE_PLAY_PACKAGE_NAME: 'com.malipetek.leziz',
    GOOGLE_PLAY_SERVICE_ACCOUNT_JSON: JSON.stringify(
      {
        type: 'service_account',
        project_id: 'leziz-prod',
        private_key_id: 'gplay_key_id_secret_abcdef123456',
        private_key: '-----BEGIN PRIVATE KEY-----\nMIIEvAIBADANBgkqhkiG9w0LEZIZ_PLAY_KEY_BODY_999999\n-----END PRIVATE KEY-----\n',
        auth_uri: 'https://accounts.google.com/o/oauth2/auth',
        token_uri: 'https://oauth2.googleapis.com/token',
      },
      null,
      2,
    ),
    PTECH_DEPLOY_NAME: 'leziz-app',
  },
  sensitive: ['EXPO_TOKEN', 'ASC_PRIVATE_KEY', 'GOOGLE_PLAY_SERVICE_ACCOUNT_JSON'],
  integrations: [
    {
      id: 'expo',
      label: 'Expo',
      names: ['EXPO_TOKEN'],
      fields: [{ name: 'EXPO_TOKEN', label: 'Access token', secret: true }],
    },
    {
      id: 'app-store-connect',
      label: 'App Store Connect',
      names: ['ASC_KEY_ID', 'ASC_PRIVATE_KEY', 'APPLE_TEAM_ID'],
      fields: [
        { name: 'ASC_KEY_ID', label: 'Key ID', secret: false },
        { name: 'ASC_PRIVATE_KEY', label: 'Private key (.p8)', secret: true, multiline: true },
        { name: 'APPLE_TEAM_ID', label: 'Apple Developer Team ID', secret: false },
      ],
    },
    {
      id: 'google-play',
      label: 'Google Play Console',
      names: ['GOOGLE_PLAY_SERVICE_ACCOUNT_JSON', 'GOOGLE_PLAY_PACKAGE_NAME'],
      fields: [
        { name: 'GOOGLE_PLAY_SERVICE_ACCOUNT_JSON', label: 'Service account key (JSON)', secret: true, multiline: true },
        { name: 'GOOGLE_PLAY_PACKAGE_NAME', label: 'App package name', secret: false },
      ],
    },
  ],
};

async function initTempRepo(files = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'varlock-fleet-repo-'));
  await run('git', ['init', '-q'], { cwd: dir });
  await run('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  await run('git', ['config', 'user.name', 'Test'], { cwd: dir });
  for (const [rel, content] of Object.entries(files)) {
    const full = join(dir, rel);
    mkdirSync(join(full, '..'), { recursive: true });
    writeFileSync(full, content);
  }
  await run('git', ['add', '-A'], { cwd: dir });
  await run('git', ['commit', '-q', '-m', 'init'], { cwd: dir });
  const base = (await run('git', ['rev-parse', 'HEAD'], { cwd: dir })).stdout.trim();
  return { dir, base };
}

test('resolveSensitiveNames honors Worker catalog, keeps run/CF tokens sensitive, and skips short values', () => {
  const names = resolveSensitiveNames({
    env: {
      EXPO_TOKEN: 'expo_live_secret_1234',
      GOOGLE_PLAY_PACKAGE_NAME: 'com.malipetek.leziz',
      SHOPIFY_COLLABORATOR_CODE: '1234', // too short (< 8 chars) for substring redaction
      PTECH_RUN_TOKEN: 'rtk_ephemeral_token_abcdef',
      CLOUDFLARE_API_TOKEN: 'cf_oauth_token_abcdef',
    },
    sensitive: ['EXPO_TOKEN', 'SHOPIFY_COLLABORATOR_CODE'],
  });
  assert.deepEqual(names, ['EXPO_TOKEN', 'PTECH_RUN_TOKEN', 'CLOUDFLARE_API_TOKEN']);

  // Talking to an older Worker without `sensitive`: fail closed on unknown vars,
  // excluding known non-secret deploy/proxy metadata.
  const legacy = resolveSensitiveNames({
    env: {
      SHOPIFY_ADMIN_TOKEN: 'shpat_secret_123456',
      PTECH_DEPLOY_NAME: 'petekkoleji',
      CLOUDFLARE_ACCOUNT_ID: '3b10da484bffbc2d9ef9f1d244cfa2f9',
      PTECH_CONNECTOR_PROXY_URL: 'https://ptechsolutions.net/api/node/runs/1/connector-proxy',
    },
  });
  assert.deepEqual(legacy, ['SHOPIFY_ADMIN_TOKEN']);
});

test('extractGuardLines extracts PEM body lines and JSON secret fields while ignoring URLs and PEM headers', () => {
  const pemLines = extractGuardLines(LEZIZ_CREDENTIALS.env.ASC_PRIVATE_KEY);
  assert.deepEqual(pemLines, ['MIGTAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBHkwdwIBAQQgLEZIZ_FAKE_PEM_BODY_0123456789']);

  const jsonLines = extractGuardLines(LEZIZ_CREDENTIALS.env.GOOGLE_PLAY_SERVICE_ACCOUNT_JSON);
  assert.ok(jsonLines.includes('gplay_key_id_secret_abcdef123456'));
  assert.ok(jsonLines.includes('MIIEvAIBADANBgkqhkiG9w0LEZIZ_PLAY_KEY_BODY_999999'));
  assert.ok(!jsonLines.some((line) => line.startsWith('https://')));
  assert.ok(!jsonLines.some((line) => line.includes('BEGIN PRIVATE KEY')));
});

test('buildSchemaText writes only schema metadata and decorators, never secret values', () => {
  const schema = buildSchemaText(LEZIZ_CREDENTIALS, {
    sensitiveNames: LEZIZ_CREDENTIALS.sensitive,
    guardNames: ['PTECH_GUARD_ASC_PRIVATE_KEY_1'],
  });
  assert.match(schema, /# Expo — Access token\n# @sensitive\nEXPO_TOKEN=/);
  assert.match(schema, /# Google Play Console — App package name\n# @sensitive=false\nGOOGLE_PLAY_PACKAGE_NAME=/);
  assert.match(schema, /# @internal @sensitive\nPTECH_GUARD_ASC_PRIVATE_KEY_1=/);
  assert.doesNotMatch(schema, /expo_live_leziz_secret/);
  assert.doesNotMatch(schema, /LEZIZ_FAKE_PEM_BODY/);
  assert.doesNotMatch(schema, /gplay_key_id_secret/);
});

test('no-op guard stays inactive when a run has no sensitive credentials', async () => {
  const guard = createCredentialGuard({
    env: { PTECH_DEPLOY_NAME: 'petekkoleji', PTECH_DEPLOY_BUILDS: 'provider' },
    sensitive: [],
    integrations: [],
  });
  assert.equal(guard.active, false);
  assert.equal(guard.mode, 'none');
  assert.equal(guard.redact('petekkoleji'), 'petekkoleji');
  assert.deepEqual(await guard.scanWorktree(tmpdir()), { ok: true, engine: 'none', detail: '' });
  guard.dispose();
});

test('fallback guard (no varlock binary) redacts stdout/stderr/JSON and scans worktree + commit history', async () => {
  const { dir, base } = await initTempRepo({ 'app.json': '{"android":{"package":"com.malipetek.leziz"}}\n' });
  const guard = createCredentialGuard(LEZIZ_CREDENTIALS, { varlockBin: false });
  try {
    assert.equal(guard.active, true);
    assert.equal(guard.mode, 'fallback');

    const lines = [];
    const res = await run(
      process.execPath,
      [
        '-e',
        'console.log(JSON.stringify({ token: process.env.EXPO_TOKEN, key: process.env.ASC_PRIVATE_KEY, pkg: process.env.GOOGLE_PLAY_PACKAGE_NAME })); console.error("err=" + process.env.EXPO_TOKEN);',
      ],
      { cwd: dir, env: runEnv(LEZIZ_CREDENTIALS.env), guard, onLine: (l) => lines.push(l) },
    );
    assert.equal(res.code, 0);
    assert.doesNotMatch(res.stdout, /expo_live_leziz_secret/);
    assert.doesNotMatch(res.stdout, /LEZIZ_FAKE_PEM_BODY/);
    assert.doesNotMatch(res.stderr, /expo_live_leziz_secret/);
    assert.match(res.stdout, /com\.malipetek\.leziz/);
    assert.ok(lines.length > 0 && !lines.join('\n').includes('expo_live_leziz_secret'));

    // Clean worktree passes (non-secret package name in app.json does not false-positive).
    assert.equal((await guard.scanWorktree(dir, { base })).ok, true);

    // Untracked file containing a PEM secret is caught.
    writeFileSync(join(dir, 'leaked.p8'), LEZIZ_CREDENTIALS.env.ASC_PRIVATE_KEY);
    const leaked = await guard.scanWorktree(dir, { base });
    assert.equal(leaked.ok, false);
    assert.equal(leaked.engine, 'fallback');
    assert.match(leaked.detail, /leaked\.p8/);
    assert.doesNotMatch(leaked.detail, /LEZIZ_FAKE_PEM_BODY/);

    // Commit-then-delete secret is still caught via base..HEAD history scan.
    await run('git', ['add', 'leaked.p8'], { cwd: dir });
    await run('git', ['commit', '-q', '-m', 'oops'], { cwd: dir });
    rmSync(join(dir, 'leaked.p8'));
    await run('git', ['add', '-A'], { cwd: dir });
    await run('git', ['commit', '-q', '-m', 'remove oops'], { cwd: dir });
    const historyLeak = await guard.scanWorktree(dir, { base });
    assert.equal(historyLeak.ok, false);
    assert.match(historyLeak.detail, /git history/);
  } finally {
    guard.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('real varlock CLI: out-of-tree schema, redacted run, clean scan, leak block, and commit-history block', async (t) => {
  const bin = resolveVarlockBin();
  if (!bin) {
    t.skip('varlock binary not installed on this machine');
    return;
  }

  // Include a broken repo-local .env.schema to prove `-p <schemaDir>/` isolates
  // the fleet guard from whatever the client repository contains.
  const { dir, base } = await initTempRepo({
    'app.json': '{"expo":{"android":{"package":"com.malipetek.leziz"}}}\n',
    '.env.schema': '# @required\nUNRELATED_MISSING_REPO_VAR=\n',
  });

  const guard = createCredentialGuard(LEZIZ_CREDENTIALS, { varlockBin: bin });
  const schemaDir = guard.schemaDir;
  try {
    assert.equal(guard.active, true);
    assert.equal(guard.mode, 'varlock');
    assert.ok(schemaDir && existsSync(join(schemaDir, '.env.schema')));
    const onDisk = readFileSync(join(schemaDir, '.env.schema'), 'utf8');
    assert.doesNotMatch(onDisk, /expo_live_leziz_secret/);
    assert.doesNotMatch(onDisk, /LEZIZ_FAKE_PEM_BODY/);

    // 1. Run a child through `varlock run`: child receives intact values (no
    //    __VARLOCK_ENV blob, no internal PTECH_GUARD_* vars), while stdout/stderr
    //    and onLine are redacted and non-secret package name stays intact.
    const liveLines = [];
    const res = await run(
      process.execPath,
      [
        '-e',
        [
          'const fs = require("node:fs");',
          'const stdin = fs.readFileSync(0, "utf8").trim();',
          'const hasBlob = "__VARLOCK_ENV" in process.env;',
          'const hasGuard = Object.keys(process.env).some((k) => k.startsWith("PTECH_GUARD_"));',
          'const pemLines = (process.env.ASC_PRIVATE_KEY || "").split("\\n").length;',
          'console.log(JSON.stringify({ stdin, hasBlob, hasGuard, pemLines, pkg: process.env.GOOGLE_PLAY_PACKAGE_NAME, token: process.env.EXPO_TOKEN, pem: process.env.ASC_PRIVATE_KEY }));',
          'console.error("stderr_leak=" + process.env.EXPO_TOKEN);',
        ].join(' '),
      ],
      {
        cwd: dir,
        input: 'prompt-from-stdin\n',
        env: runEnv(LEZIZ_CREDENTIALS.env),
        guard,
        onLine: (l) => liveLines.push(l),
      },
    );
    assert.equal(res.code, 0, res.stderr);
    const parsed = JSON.parse(res.stdout.trim());
    assert.equal(parsed.stdin, 'prompt-from-stdin');
    assert.equal(parsed.hasBlob, false);
    assert.equal(parsed.hasGuard, false);
    assert.equal(parsed.pemLines, 3);
    assert.equal(parsed.pkg, 'com.malipetek.leziz');
    assert.doesNotMatch(res.stdout, /expo_live_leziz_secret/);
    assert.doesNotMatch(res.stdout, /LEZIZ_FAKE_PEM_BODY/);
    assert.doesNotMatch(res.stderr, /expo_live_leziz_secret/);
    assert.ok(liveLines.length === 1 && !liveLines[0].includes('expo_live_leziz_secret'));

    // 2. Clean repo passes `varlock scan` even with com.malipetek.leziz in app.json.
    const clean = await guard.scanWorktree(dir, { base });
    assert.equal(clean.ok, true, clean.detail);
    assert.equal(clean.engine, 'varlock');

    // 3. Single-line token leak is blocked.
    writeFileSync(join(dir, 'config.ts'), `export const t = "${LEZIZ_CREDENTIALS.env.EXPO_TOKEN}";\n`);
    const tokenLeak = await guard.scanWorktree(dir, { base });
    assert.equal(tokenLeak.ok, false);
    assert.equal(tokenLeak.engine, 'varlock');
    assert.doesNotMatch(tokenLeak.detail, /expo_live_leziz_secret/);
    rmSync(join(dir, 'config.ts'));

    // 4. Multiline .p8 PEM key leak is blocked (via derived @internal @sensitive guard).
    writeFileSync(join(dir, 'AuthKey.p8'), LEZIZ_CREDENTIALS.env.ASC_PRIVATE_KEY);
    const pemLeak = await guard.scanWorktree(dir, { base });
    assert.equal(pemLeak.ok, false);
    assert.doesNotMatch(pemLeak.detail, /LEZIZ_FAKE_PEM_BODY/);
    rmSync(join(dir, 'AuthKey.p8'));

    // 5. Pretty-printed Google Play service account JSON leak is blocked.
    writeFileSync(join(dir, 'play-key.json'), LEZIZ_CREDENTIALS.env.GOOGLE_PLAY_SERVICE_ACCOUNT_JSON);
    const jsonLeak = await guard.scanWorktree(dir, { base });
    assert.equal(jsonLeak.ok, false);
    assert.doesNotMatch(jsonLeak.detail, /gplay_key_id_secret/);

    // 6. Commit-then-delete attack is blocked by the base..HEAD commit history scan.
    await run('git', ['add', 'play-key.json'], { cwd: dir });
    await run('git', ['commit', '-q', '-m', 'leak key'], { cwd: dir });
    rmSync(join(dir, 'play-key.json'));
    await run('git', ['add', '-A'], { cwd: dir });
    await run('git', ['commit', '-q', '-m', 'delete key'], { cwd: dir });
    const historyLeak = await guard.scanWorktree(dir, { base });
    assert.equal(historyLeak.ok, false);
    assert.match(historyLeak.detail, /commit history/i);
    assert.doesNotMatch(historyLeak.detail, /gplay_key_id_secret/);
  } finally {
    guard.dispose();
    assert.equal(existsSync(schemaDir), false);
    rmSync(dir, { recursive: true, force: true });
  }
});
