import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import {
  __resetOnboardingCacheForTests,
  appendProjectHouseRule,
  buildProjectOnboarding,
  chatProjectOnboarding,
  steerProjectCaptain,
  updateOnboardingState,
} from '../src/onboarding.ts';
import { verifyProjectGitHub } from '../src/ghapp.ts';
import { linkProjects } from '../src/github.ts';
import { portal } from '../src/portal.ts';
import { sealProjectSecret } from '../src/projectAccess.ts';
import { sha256 } from '../src/shared.ts';

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

async function ecPrivatePem(): Promise<string> {
  const pair = (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])) as CryptoKeyPair;
  const pkcs8 = await crypto.subtle.exportKey('pkcs8', pair.privateKey);
  const b64 = Buffer.from(pkcs8).toString('base64');
  return `-----BEGIN PRIVATE KEY-----\n${b64.match(/.{1,64}/g)?.join('\n') ?? b64}\n-----END PRIVATE KEY-----\n`;
}

function makeMemoryEnv(project: any, initialSecrets: Array<{ name: string; value_enc: string }> = []) {
  let stateRow: any = null;
  const messages: any[] = [];
  const checks = new Map<string, any>();
  const secrets = [...initialSecrets];
  const tickets: any[] = [];

  const env = {
    SESSION_SECRET: 'test-session-secret-0123456789abcdef',
    PORTAL_URL: 'https://ptechsolutions.net',
    DB: {
      async batch(stmts: any[]) {
        return Promise.all(stmts.map((s) => s.run()));
      },
      prepare(sql: string) {
        return {
          bind(...args: any[]) {
            return {
              async first() {
                if (sql.includes('FROM projects WHERE id = ?')) return project;
                if (sql.includes('FROM project_onboarding_state WHERE project_id = ?')) return stateRow;
                if (sql.includes('FROM tickets WHERE project_id = ?')) return { n: tickets.length };
                if (sql.includes('FROM settings')) return null;
                if (sql.includes('INSERT INTO tickets')) {
                  const id = tickets.length + 100;
                  tickets.push({ id, title: args[2] });
                  return { id };
                }
                return null;
              },
              async all() {
                if (sql.includes('FROM project_secrets')) return { results: secrets };
                if (sql.includes('FROM project_integration_checks')) return { results: [...checks.values()] };
                if (sql.includes('FROM sites')) return { results: [] };
                if (sql.includes('FROM project_onboarding_messages')) {
                  return { results: [...messages].reverse().slice(0, Number(args[1] ?? 40)) };
                }
                return { results: [] };
              },
              async run() {
                if (sql.startsWith('UPDATE projects SET solutions')) {
                  project.solutions = args[0];
                } else if (sql.includes('INSERT INTO project_onboarding_state')) {
                  stateRow = {
                    project_id: args[0],
                    current_step: args[1],
                    dismissed: args[2] ?? 0,
                    skipped_steps: typeof args[3] === 'string' ? args[3] : '[]',
                    completed_at: args[4] ?? null,
                    updated_at: args[5] ?? args[3] ?? 1,
                  };
                } else if (sql.includes('DELETE FROM project_onboarding_messages')) {
                  messages.length = 0;
                } else if (sql.includes('INSERT INTO project_onboarding_messages')) {
                  const isAssistant = sql.includes("'assistant'");
                  messages.push({
                    id: messages.length + 1,
                    project_id: args[0],
                    role: isAssistant ? 'assistant' : 'user',
                    actor_role: isAssistant ? 'assistant' : args[1],
                    author_name: isAssistant ? 'PTech Onboarding Guide' : args[2],
                    body: isAssistant ? args[1] : args[3],
                    actions_json: isAssistant ? args[2] : null,
                    suggested_step: isAssistant ? args[3] : null,
                    created_at: isAssistant ? args[4] : args[4],
                  });
                } else if (sql.includes('INSERT INTO project_integration_checks')) {
                  checks.set(args[1], { integration: args[1], ok: args[2], detail: args[3], checked_at: args[4] });
                }
                return { meta: { changes: 1 } };
              },
            };
          },
          async run() {
            return { meta: { changes: 0 } };
          },
        };
      },
    },
  } as any;

  return { env, project, messages, checks, tickets, getState: () => stateRow };
}

test('buildProjectOnboarding builds iOS-specific step graph with visuals, links, and progress', async () => {
  __resetOnboardingCacheForTests();
  const { env } = makeMemoryEnv({
    id: 'p-shipfit',
    name: 'ShipFit',
    slug: 'shipfit',
    kind: 'existing',
    repo: null,
    repo_error: null,
    solutions: '["mobile-ios"]',
    owner_user_id: 'u-1',
    github_installation_id: null,
    deploy_target: null,
  });

  const snap = await buildProjectOnboarding(env, 'p-shipfit', 'admin');
  assert.ok(snap);
  assert.deepEqual(snap.steps.map((s) => s.id), ['solutions', 'github', 'integration:app-store-connect', 'pipelines', 'ready']);
  assert.equal(snap.steps[0].state, 'done');
  assert.equal(snap.steps[1].state, 'todo');
  assert.equal(snap.steps[2].visual, 'app-store-connect');
  assert.equal(snap.steps[2].deepLink, 'https://appstoreconnect.apple.com/access/integrations/api');
  assert.equal(snap.steps[3].visual, 'xcode-cloud');
  assert.equal(snap.nextStepId, 'github');
  assert.equal(snap.progress.requiredDone, 1);
  assert.equal(snap.progress.requiredTotal, 3);
  assert.equal(snap.progress.ready, false);
});

test('updateOnboardingState persists active step, skipped optional step, and chat reset', async () => {
  __resetOnboardingCacheForTests();
  const { env } = makeMemoryEnv({
    id: 'p-shipfit',
    name: 'ShipFit',
    slug: 'shipfit',
    kind: 'existing',
    repo: 'https://github.com/acme/shipfit',
    repo_error: null,
    solutions: '["mobile-ios"]',
    owner_user_id: 'u-1',
    github_installation_id: 9,
    deploy_target: null,
  });

  await updateOnboardingState(env, 'p-shipfit', { currentStep: 'pipelines', skipStep: 'pipelines' });
  const snap = await buildProjectOnboarding(env, 'p-shipfit', 'client', {
    fetchImpl: (async () => json({}, 404)) as typeof fetch,
    getGitHubToken: async () => ({ token: 'ghs_test' }),
  });
  assert.ok(snap);
  assert.equal(snap.activeStepId, 'pipelines');
  assert.equal(snap.steps.find((s) => s.id === 'pipelines')?.state, 'skipped');
  assert.deepEqual(snap.state.skippedSteps, ['pipelines']);
});

test('chatProjectOnboarding runs tool calls, verifies ASC Individual Key, and persists history', async () => {
  __resetOnboardingCacheForTests();
  const pem = await ecPrivatePem();
  const baseEnv = { SESSION_SECRET: 'test-session-secret-0123456789abcdef' } as any;
  const secrets = [
    { name: 'ASC_KEY_ID', value_enc: await sealProjectSecret(baseEnv, 'p-shipfit', 'ASC_KEY_ID', 'INDIV99') },
    { name: 'ASC_PRIVATE_KEY', value_enc: await sealProjectSecret(baseEnv, 'p-shipfit', 'ASC_PRIVATE_KEY', pem) },
  ];
  const { env, messages } = makeMemoryEnv(
    {
      id: 'p-shipfit',
      name: 'ShipFit',
      slug: 'shipfit',
      kind: 'existing',
      repo: 'https://github.com/acme/shipfit',
      repo_error: null,
      solutions: '["mobile-ios"]',
      owner_user_id: 'u-1',
      github_installation_id: 9,
      deploy_target: null,
    },
    secrets,
  );

  let turn = 0;
  const out = await chatProjectOnboarding(
    env,
    'p-shipfit',
    { userId: 'u-1', email: 'founder@shipfit.app', name: 'Ali', role: 'client' },
    'I dropped my .p8 file — can you verify App Store Connect now?',
    { stepId: 'integration:app-store-connect' },
    {
      fetchImpl: (async (input: any) => {
        const url = String(input);
        if (url.includes('/v1/apps?limit=5')) return json({ data: [{ id: 'app-1' }] });
        if (url.includes('/v1/ciProducts')) return json({ data: [] });
        return json({}, 404);
      }) as typeof fetch,
      getGitHubToken: async () => ({ token: 'ghs_test' }),
      chatImpl: async () => {
        turn += 1;
        if (turn === 1) {
          return {
            message: {
              role: 'assistant',
              content: null,
              tool_calls: [{ id: 'tc-1', type: 'function', function: { name: 'verify_integration', arguments: '{"integrationId":"app-store-connect"}' } }],
            },
          };
        }
        return {
          message: {
            role: 'assistant',
            content: 'App Store Connect is verified (1 app via your Individual Key). Next up: link Xcode Cloud or draft GitHub Actions.',
          },
        };
      },
    },
  );

  assert.equal(out.ok, true);
  if (out.ok) {
    assert.match(out.reply, /App Store Connect is verified/);
    assert.equal(out.actions.length, 1);
    assert.equal(out.actions[0].ok, true);
    assert.match(out.actions[0].label, /Verified App Store Connect/);
    assert.equal(out.onboarding.steps.find((s) => s.id === 'integration:app-store-connect')?.state, 'done');
    assert.equal(out.onboarding.progress.ready, true);
    assert.equal(out.onboarding.messages.length, 2);
    assert.equal(messages.length, 2);
  }
});

test('buildProjectOnboarding, updateOnboardingState and chatProjectOnboarding run cleanly against real SQLite migrations (0001..0057 auto-bootstrap)', async () => {
  __resetOnboardingCacheForTests();
  const sql = new DatabaseSync(':memory:');
  for (const file of readdirSync(new URL('../migrations/', import.meta.url))
    .filter((f) => f.endsWith('.sql') && !f.startsWith('0058_'))
    .sort()) {
    sql.exec(readFileSync(new URL(`../migrations/${file}`, import.meta.url), 'utf8'));
  }
  sql.exec(`
    INSERT INTO users (id, email, role, created_at, verified_at) VALUES ('u-admin', 'malipetek@gmail.com', 'admin', 100, 100);
    INSERT INTO projects (id, slug, name, kind, solutions, owner_user_id, created_at) VALUES ('p-leziz', 'leziz-app', 'Leziz App', 'existing', '["mobile-cross"]', 'u-admin', 100);
    INSERT INTO sites (id, project_id, slug, name, state, host, custom_domain, created_at, updated_at) VALUES ('s-1', 'p-leziz', 'leziz-app', 'Leziz Web', 'ready', 'ours', 'leziz.example.com', 100, 100);
  `);
  const DB = {
    prepare(query: string) {
      let values: unknown[] = [];
      const stmt = {
        bind(...args: unknown[]) {
          values = args.map((v) => (v === undefined ? null : v));
          return stmt;
        },
        async first() {
          return sql.prepare(query).get(...(values as never[])) ?? null;
        },
        async all() {
          return { results: sql.prepare(query).all(...(values as never[])) };
        },
        async run() {
          const r = sql.prepare(query).run(...(values as never[]));
          return { meta: { changes: Number(r.changes) } };
        },
      };
      return stmt;
    },
    async batch(statements: { run: () => Promise<unknown> }[]) {
      return Promise.all(statements.map((s) => s.run()));
    },
  };
  const env = { DB, SESSION_SECRET: 'test-session-secret-0123456789abcdef', PORTAL_URL: 'https://ptechsolutions.net' } as any;

  const snap = await buildProjectOnboarding(env, 'p-leziz', 'admin');
  assert.ok(snap);
  assert.equal(snap.projectName, 'Leziz App');
  assert.ok(snap.steps.some((s) => s.id === 'pipelines'));

  await updateOnboardingState(env, 'p-leziz', { currentStep: 'pipelines', skipStep: 'pipelines' });
  const chat = await chatProjectOnboarding(
    env,
    'p-leziz',
    { userId: 'u-admin', email: 'malipetek@gmail.com', name: 'Ali', role: 'admin' },
    'How should we build this app?',
    { stepId: 'pipelines' },
  );
  assert.equal(chat.ok, true);
  if (chat.ok) {
    assert.equal(chat.onboarding.messages.length, 2);
    assert.equal(chat.onboarding.steps.find((s) => s.id === 'pipelines')?.state, 'skipped');
  }

  // Captain 1-line steer: remember rule, queue a task, approve it, dismiss it.
  const remembered = await steerProjectCaptain(
    env,
    'p-leziz',
    { userId: 'u-admin', email: 'malipetek@gmail.com', name: 'Ali', role: 'admin' },
    'remember: Never touch Turkish pricing without asking',
  );
  assert.equal(remembered.ok, true);
  if (remembered.ok) {
    assert.equal(remembered.action, 'remembered');
    assert.match(remembered.summary, /Saved to House Rules/);
  }
  const dup = await appendProjectHouseRule(env, 'p-leziz', 'never touch turkish pricing without asking');
  assert.equal(dup.ok, true);
  if (dup.ok) assert.equal(dup.alreadyPresent, true);

  const created = await steerProjectCaptain(
    env,
    'p-leziz',
    { userId: 'u-admin', email: 'malipetek@gmail.com', name: 'Ali', role: 'admin' },
    'Fix mobile checkout spacing',
  );
  assert.equal(created.ok, true);
  if (created.ok && created.ticketId) {
    assert.equal(created.action, 'queued');
    const approved = await steerProjectCaptain(
      env,
      'p-leziz',
      { userId: 'u-admin', email: 'malipetek@gmail.com', name: 'Ali', role: 'admin' },
      `approve #${created.ticketId}`,
    );
    assert.equal(approved.ok, true);
    if (approved.ok) assert.equal(approved.action, 'approved');
    const dismissed = await steerProjectCaptain(
      env,
      'p-leziz',
      { userId: 'u-admin', email: 'malipetek@gmail.com', name: 'Ali', role: 'admin' },
      `dismiss #${created.ticketId}`,
    );
    assert.equal(dismissed.ok, true);
    if (dismissed.ok) assert.equal(dismissed.action, 'dismissed');
  }
});

function sqliteEnv() {
  const sql = new DatabaseSync(':memory:');
  for (const file of readdirSync(new URL('../migrations/', import.meta.url))
    .filter((f) => f.endsWith('.sql'))
    .sort()) {
    sql.exec(readFileSync(new URL(`../migrations/${file}`, import.meta.url), 'utf8'));
  }
  const DB = {
    prepare(query: string) {
      let values: unknown[] = [];
      const stmt = {
        bind(...args: unknown[]) {
          values = args.map((v) => (v === undefined ? null : v));
          return stmt;
        },
        async first() {
          return sql.prepare(query).get(...(values as never[])) ?? null;
        },
        async all() {
          return { results: sql.prepare(query).all(...(values as never[])) };
        },
        async run() {
          const r = sql.prepare(query).run(...(values as never[]));
          return { meta: { changes: Number(r.changes) } };
        },
      };
      return stmt;
    },
    async batch(statements: { run: () => Promise<unknown> }[]) {
      return Promise.all(statements.map((s) => s.run()));
    },
  };
  const env = {
    DB,
    RATE_LIMIT: { async get() { return null; }, async put() {} },
    SESSION_SECRET: 'test-session-secret-0123456789abcdef',
    PORTAL_URL: 'https://ptechsolutions.net',
  } as any;
  return { sql, env };
}

test('verifyProjectGitHub & buildProjectOnboarding detect PTech agency repo on client-owned project and never borrow another client install', async () => {
  __resetOnboardingCacheForTests();
  const { sql, env } = sqliteEnv();
  sql.exec(`
    INSERT INTO users (id, email, role, created_at, verified_at) VALUES
      ('u-admin', 'malipetek@gmail.com', 'admin', 100, 100),
      ('u-client', 'petekkoleji2023@gmail.com', 'client', 100, 100),
      ('u-stranger', 'stranger@example.com', 'client', 100, 100);
    INSERT INTO github_installations (id, user_id, account_login, account_type, repository_selection, created_at, updated_at) VALUES
      (189539739, 'u-admin', 'malipetek', 'User', 'all', 100, 200),
      (999, 'u-stranger', 'stranger-org', 'Organization', 'all', 100, 200);
    INSERT INTO projects (id, slug, name, kind, repo, repo_kind, solutions, owner_user_id, github_installation_id, created_at) VALUES
      ('p-petek', 'petekkoleji', 'Petek Koleji', 'existing', 'https://github.com/malipetek/petekkoleji.com.tr', 'repo', '["web"]', 'u-client', NULL, 100),
      ('p-isolated', 'isolated', 'Isolated Client', 'existing', 'https://github.com/stranger-org/app', 'repo', '["web"]', 'u-client', NULL, 100);
  `);

  // 1. Client-owned project whose repo lives in PTech's admin GitHub account self-heals on load.
  const snap = await buildProjectOnboarding(env, 'p-petek', 'admin', {
    getGitHubToken: async (_env, id) => {
      assert.equal(id, 189539739);
      return { token: 'ghs_agency' };
    },
    fetchImpl: (async (input: any) => {
      const url = String(input);
      if (url === 'https://api.github.com/repos/malipetek/petekkoleji.com.tr') {
        return json({ full_name: 'malipetek/petekkoleji.com.tr', default_branch: 'main', private: true });
      }
      return json({}, 404);
    }) as typeof fetch,
  });
  assert.ok(snap);
  assert.equal(snap.github?.connected, true);
  assert.equal(snap.github?.verified, true);
  assert.equal(snap.github?.via, 'agency');
  assert.equal(snap.github?.installationId, 189539739);
  assert.equal(snap.steps.find((s) => s.id === 'github')?.state, 'done');
  assert.equal(
    (sql.prepare("SELECT github_installation_id FROM projects WHERE id = 'p-petek'").get() as any).github_installation_id,
    189539739,
  );

  // 2. Rule #2: another client's GitHub installation is NEVER borrowed or attached.
  const isolated = await verifyProjectGitHub(env, 'p-isolated', {
    getGitHubToken: async () => {
      throw new Error('must never mint a token for another client installation');
    },
  });
  assert.ok(isolated);
  assert.equal(isolated.connected, false);
  assert.equal(isolated.reason, 'owner_no_github');
  assert.match(isolated.detail, /petekkoleji2023@gmail\.com/);
  assert.equal(
    (sql.prepare("SELECT github_installation_id FROM projects WHERE id = 'p-isolated'").get() as any).github_installation_id,
    null,
  );
});

test('verify_github tool updates corrected repo URL, diagnoses 404 repo_not_granted honestly, and PUT /admin/projects/:id/repo preserves eligible installation', async () => {
  __resetOnboardingCacheForTests();
  const { sql, env } = sqliteEnv();
  sql.exec(`
    INSERT INTO users (id, email, role, created_at, verified_at) VALUES
      ('u-admin', 'malipetek@gmail.com', 'admin', 100, 100),
      ('u-client', 'petekkoleji2023@gmail.com', 'client', 100, 100);
    INSERT INTO github_installations (id, user_id, account_login, account_type, repository_selection, created_at, updated_at) VALUES
      (189539739, 'u-admin', 'malipetek', 'User', 'selected', 100, 200);
    INSERT INTO projects (id, slug, name, kind, repo, repo_kind, solutions, owner_user_id, github_installation_id, created_at) VALUES
      ('p-petek', 'petekkoleji', 'Petek Koleji', 'existing', 'https://github.com/malipetek/petekkoleji', 'repo', '["web"]', 'u-client', NULL, 100);
  `);

  // Missing repo returns exact repo_not_granted diagnosis (never marks connected).
  const missing = await verifyProjectGitHub(env, 'p-petek', {
    getGitHubToken: async () => ({ token: 'ghs_selected' }),
    fetchImpl: (async () => json({ message: 'Not Found' }, 404)) as typeof fetch,
  });
  assert.ok(missing);
  assert.equal(missing.connected, false);
  assert.equal(missing.reason, 'repo_not_granted');
  assert.match(missing.detail, /selected repositories only/);

  // Onboarding agent verify_github tool accepts corrected repo URL and verifies live access.
  let turn = 0;
  const chat = await chatProjectOnboarding(
    env,
    'p-petek',
    { userId: 'u-admin', email: 'malipetek@gmail.com', name: 'Ali', role: 'admin' },
    'https://github.com/malipetek/petekkoleji.com.tr not petekkoleji',
    { stepId: 'github' },
    {
      getGitHubToken: async () => ({ token: 'ghs_selected' }),
      fetchImpl: (async (input: any) => {
        const url = String(input);
        if (url === 'https://api.github.com/repos/malipetek/petekkoleji.com.tr') {
          return json({ full_name: 'malipetek/petekkoleji.com.tr', default_branch: 'main', private: true });
        }
        return json({ message: 'Not Found' }, 404);
      }) as typeof fetch,
      chatImpl: async () => {
        turn += 1;
        if (turn === 1) {
          return {
            message: {
              role: 'assistant',
              content: null,
              tool_calls: [
                {
                  id: 'tc-gh-1',
                  type: 'function',
                  function: {
                    name: 'verify_github',
                    arguments: JSON.stringify({ repo: 'https://github.com/malipetek/petekkoleji.com.tr' }),
                  },
                },
              ],
            },
          };
        }
        return {
          message: {
            role: 'assistant',
            content: 'Updated and verified `malipetek/petekkoleji.com.tr` — GitHub is connected.',
          },
        };
      },
    },
  );
  assert.equal(chat.ok, true);
  if (chat.ok) {
    assert.equal(chat.actions.length, 1);
    assert.equal(chat.actions[0].ok, true);
    assert.match(chat.actions[0].label, /Verified GitHub: malipetek\/petekkoleji\.com\.tr/);
    assert.equal(chat.onboarding.steps.find((s) => s.id === 'github')?.state, 'done');
  }

  // PUT /admin/projects/:id/repo resolves the matching agency installation instead of wiping it to NULL.
  const token = 'admin-repo-test-token';
  sql.prepare('INSERT INTO sessions (token_hash, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)')
    .run(await sha256(token), 'u-admin', Math.floor(Date.now() / 1000) + 3600, 100);
  const res = await portal.request(
    '/admin/projects/p-petek/repo',
    {
      method: 'PUT',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ repo: 'https://github.com/malipetek/petekkoleji.com.tr' }),
    },
    env,
    { waitUntil() {}, passThroughOnException() {} } as any,
  );
  assert.equal(res.status, 200);
  const body = (await res.json()) as any;
  assert.equal(body.ok, true);
  assert.equal(body.github.connected, true);
  assert.equal(body.github.installationId, 189539739);

  // Admin linkProjects also links unlinked @malipetek repos even when owned by a client.
  sql.exec("UPDATE projects SET github_installation_id = NULL WHERE id = 'p-petek'");
  await linkProjects(env, 'u-admin');
  assert.equal(
    (sql.prepare("SELECT github_installation_id FROM projects WHERE id = 'p-petek'").get() as any).github_installation_id,
    189539739,
  );
});
