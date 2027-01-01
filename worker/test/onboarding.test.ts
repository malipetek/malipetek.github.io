import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import {
  SOLUTION_CAPABILITIES,
  __resetOnboardingCacheForTests,
  afterProjectFactsChanged,
  appendProjectHouseRule,
  buildProjectOnboarding,
  capabilitiesFor,
  chatProjectOnboarding,
  deriveOnboarding,
  onboardingStepIdsFor,
  pruneOnboardingStateForSolutions,
  pruneSkippedSteps,
  steerProjectCaptain,
  updateOnboardingState,
  type DerivedOnboarding,
  type OnboardingFacts,
  type OnboardingViewer,
} from '../src/onboarding.ts';
import { SOLUTION_CATALOG } from '../src/solutions.ts';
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

test('verify_github refuses a repo change while a run is in flight', async () => {
  __resetOnboardingCacheForTests();
  const { sql, env } = sqliteEnv();
  sql.exec(`
    INSERT INTO users (id, email, role, created_at, verified_at) VALUES
      ('u-admin', 'malipetek@gmail.com', 'admin', 100, 100),
      ('u-client', 'petekkoleji2023@gmail.com', 'client', 100, 100);
    INSERT INTO projects (id, slug, name, kind, repo, repo_kind, solutions, owner_user_id, created_at) VALUES
      ('p-run', 'shop', 'Shop', 'existing', 'https://github.com/acme/shop', 'repo', '["web"]', 'u-client', 100);
    INSERT INTO github_installations (id, user_id, account_login, account_type, repository_selection, created_at, updated_at) VALUES
      (9, 'u-client', 'acme', 'User', 'all', 100, 100);
    INSERT INTO tickets (id, user_id, project_id, title, status, kind, created_at, updated_at) VALUES
      (1, 'u-client', 'p-run', 'T', 'approved', 'client', 100, 100);
    INSERT INTO ticket_runs (ticket_id, status, started_at) VALUES (1, 'running', 100);
  `);
  const actor = { userId: 'u-admin', email: 'malipetek@gmail.com', name: 'Ali', role: 'admin' };
  const repo = () => (sql.prepare(`SELECT repo FROM projects WHERE id = 'p-run'`).get() as any).repo;
  let turn = 0;
  const verify = (target: string) => chatProjectOnboarding(
    env,
    'p-run',
    actor,
    'check the repo',
    { stepId: 'github' },
    {
      chatImpl: async () => {
        turn += 1;
        if (turn % 2 === 1) {
          return {
            message: {
              role: 'assistant',
              content: null,
              tool_calls: [
                { id: 'tc-gh', type: 'function', function: { name: 'verify_github', arguments: JSON.stringify({ repo: target }) } },
              ],
            },
          };
        }
        return { message: { role: 'assistant', content: 'Done.' } };
      },
      getGitHubToken: async () => ({ token: 'ghs_test' }),
      fetchImpl: (async (input: any) => {
        const url = String(input);
        const m = url.match(/github\.com\/repos\/([\w.-]+\/[\w.-]+)/);
        return m ? json({ full_name: m[1], default_branch: 'main', private: true }) : json({ message: 'Not Found' }, 404);
      }) as typeof fetch,
    },
  );

  const blocked = await verify('https://github.com/acme/widgets');
  assert.equal(blocked.ok, true);
  if (blocked.ok) {
    assert.equal(blocked.actions.length, 1);
    assert.equal(blocked.actions[0].ok, false);
    assert.match(blocked.actions[0].label, /run in flight/);
  }
  assert.equal(repo(), 'https://github.com/acme/shop');

  // The stored repo is a no-op and still verifies mid-run.
  const same = await verify('https://github.com/acme/shop');
  assert.equal(same.ok, true);
  if (same.ok) assert.equal(same.actions[0].ok, true);

  // Once the run finishes a different repo goes through.
  sql.exec(`UPDATE ticket_runs SET status = 'ok', finished_at = 200 WHERE ticket_id = 1`);
  const free = await verify('https://github.com/acme/widgets');
  assert.equal(free.ok, true);
  if (free.ok) assert.equal(free.actions[0].ok, true);
  assert.equal(repo(), 'https://github.com/acme/widgets');
});

/* ——————————————————————— Onboarding v2: the pure step graph ——————————————————————— */

const ACCOUNT_ID = 'a'.repeat(32);

function graphFacts(project: Record<string, unknown> = {}, extra: Record<string, unknown> = {}): OnboardingFacts {
  return {
    project: {
      id: 'p-graph',
      name: 'Graph',
      slug: 'graph',
      kind: 'existing',
      repo: null,
      repo_error: null,
      solutions: null,
      owner_user_id: 'u-owner',
      github_installation_id: null,
      deploy_target: null,
      ...project,
    },
    links: {
      connections: 'https://portal.test/portal/#/connections',
      project: 'https://portal.test/portal/#/project/p-graph',
    },
    ...extra,
  } as OnboardingFacts;
}

function graphIds(d: DerivedOnboarding): string[] {
  return d.steps.map((s) => s.id);
}

function graphStep(d: DerivedOnboarding, id: string) {
  const step = d.steps.find((s) => s.id === id);
  assert.ok(step, `step "${id}" missing from graph [${graphIds(d).join(', ')}]`);
  return step;
}

function deployTarget(over: Record<string, unknown> = {}): string {
  return JSON.stringify({
    provider: 'cloudflare',
    kind: 'pages',
    name: 'acme-site',
    productionBranch: 'main',
    ...over,
  });
}

function liveGrant(over: Record<string, unknown> = {}) {
  return { id: 5, accounts: [{ id: ACCOUNT_ID, name: 'Acme Ltd' }], lapsed: false, revoked: false, ...over };
}

function githubDiag(reason: string, over: Record<string, unknown> = {}) {
  const connected = reason === 'connected';
  return {
    ok: connected,
    connected,
    verified: connected,
    linked: false,
    reason,
    repo: 'https://github.com/acme/site',
    repoOwner: 'acme',
    repoName: 'acme/site',
    installationId: 9,
    accountLogin: 'acme',
    repositorySelection: 'selected',
    via: 'owner',
    ownerEmail: 'owner@acme.test',
    ownerInstallations: [],
    detail: `diag:${reason}`,
    ...over,
  } as any;
}

test('the solutions capability table covers every catalog solution and decides the graph shape', () => {
  // Rule 2: capabilities are a table, not a ternary guess. A new solution cannot
  // silently inherit web hosting or a code repo.
  for (const solution of SOLUTION_CATALOG) {
    assert.ok(SOLUTION_CAPABILITIES[solution.id], `no capability row for solution "${solution.id}"`);
  }
  assert.deepEqual(capabilitiesFor([]), { code: false, web: false, mobile: false });
  assert.deepEqual(capabilitiesFor(['web']), { code: true, web: true, mobile: false });
  assert.equal(capabilitiesFor(['mobile-cross']).mobile, true);
  assert.equal(capabilitiesFor(['mobile-cross']).web, false);
  assert.equal(capabilitiesFor(['shopify']).web, false);
  assert.equal(capabilitiesFor(['ai-workspace']).code, false);
  assert.equal(capabilitiesFor(['unknown-catalog-id']).code, false);
});

test('deriveOnboarding: empty solutions enables nothing but the solutions step', () => {
  const admin = deriveOnboarding(graphFacts(), 'admin');
  assert.deepEqual(graphIds(admin), ['solutions', 'ready']);
  assert.equal(graphStep(admin, 'solutions').state, 'todo');
  assert.equal(graphStep(admin, 'solutions').required, true);
  assert.equal(admin.nextStepId, 'solutions');
  assert.equal(admin.progress.total, 1);
  assert.equal(admin.progress.ready, false);

  // Every viewer. "[]" must never invent GitHub or hosting (the old ternaries did).
  const viewers: OnboardingViewer[] = ['admin', 'owner', 'member', 'trusted_dev', 'client'];
  for (const viewer of viewers) {
    const d = deriveOnboarding(graphFacts(), viewer);
    assert.deepEqual(graphIds(d), ['solutions', 'ready'], `viewer ${viewer}`);
    assert.equal(d.progress.ready, false, `viewer ${viewer} must not be ready without a project type`);
  }
});

test('the owner step is in every graph while it is missing, and non-admins see PTech doing it', () => {
  const viewerNeedsOwner = graphFacts({ solutions: '["web"]', owner_user_id: null });

  // Admin: their job, with a control.
  const admin = deriveOnboarding(viewerNeedsOwner, 'admin');
  const adminOwner = graphStep(admin, 'owner');
  assert.equal(adminOwner.state, 'todo');
  assert.equal(adminOwner.required, true);
  assert.equal(adminOwner.actor, 'you');
  assert.equal(adminOwner.reasonCode, 'no_owner');
  assert.equal(adminOwner.actions?.some((a) => a.id === 'assign_owner'), true);
  assert.equal(graphStep(admin, 'github').blockedBy, 'owner');

  // Everyone else: PTech's job, blocked, never required, never demanded.
  for (const viewer of ['owner', 'member', 'trusted_dev', 'client'] as OnboardingViewer[]) {
    const d = deriveOnboarding(viewerNeedsOwner, viewer);
    assert.deepEqual(graphIds(d), ['solutions', 'owner', 'github', 'hosting', 'ready'], `viewer ${viewer}`);
    const owner = graphStep(d, 'owner');
    assert.equal(owner.actor, 'ptech', `viewer ${viewer}`);
    assert.equal(owner.state, 'blocked', `viewer ${viewer}`);
    assert.equal(owner.required, false, `viewer ${viewer}`);
    assert.equal(owner.reasonCode, 'no_owner', `viewer ${viewer}`);
    assert.match(owner.summary + owner.detail, /assigning an owner/i);
    for (const id of ['github', 'hosting']) {
      const step = graphStep(d, id);
      assert.equal(step.blockedBy, 'owner', `${viewer}/${id}`);
      assert.equal(step.state, 'blocked', `${viewer}/${id}`);
      assert.equal(step.required, false, `${viewer}/${id} must not be a required step they cannot complete`);
    }
    assert.equal(graphStep(d, 'ready').state, 'blocked', `viewer ${viewer}`);
    assert.equal(d.progress.ready, false, `viewer ${viewer}`);
    // The invariant clients must never see: a required step that is blocked.
    assert.deepEqual(
      d.steps.filter((s) => s.required && s.state === 'blocked').map((s) => s.id),
      [],
      `viewer ${viewer}`,
    );
  }

  // Integrations are owner-credential steps too.
  const shopify = deriveOnboarding(graphFacts({ solutions: '["shopify"]', owner_user_id: null }), 'member');
  const integration = graphStep(shopify, 'integration:shopify');
  assert.equal(integration.state, 'blocked');
  assert.equal(integration.blockedBy, 'owner');
  assert.equal(integration.required, false);

  // With an owner, the step disappears and required steps are actionable again.
  for (const viewer of ['admin', 'owner', 'member', 'trusted_dev'] as OnboardingViewer[]) {
    const d = deriveOnboarding(graphFacts({ solutions: '["web"]' }), viewer);
    assert.equal(graphIds(d).includes('owner'), false, `viewer ${viewer}`);
    assert.equal(graphStep(d, 'github').required, true, `viewer ${viewer}`);
  }
});

test('hosting is required for web delivery and done only while the owner Cloudflare grant is live', () => {
  // No target: required and open.
  const none = deriveOnboarding(graphFacts({ solutions: '["web"]' }), 'owner');
  const noTarget = graphStep(none, 'hosting');
  assert.equal(noTarget.required, true);
  assert.equal(noTarget.state, 'todo');
  assert.equal(noTarget.reasonCode, 'no_target');

  // A target with no connection recorded is adopted.
  const plain = deriveOnboarding(
    graphFacts({ solutions: '["web"]', deploy_target: deployTarget() }),
    'owner',
  );
  assert.equal(graphStep(plain, 'hosting').state, 'done');

  // A ready preview site is adopted too.
  const preview = deriveOnboarding(
    graphFacts(
      { solutions: '["web"]' },
      { sites: [{ id: 's-1', name: 'Acme', slug: 'acme', state: 'ready', host: 'ours', custom_domain: 'acme.test', cloudflare_production_url: null }] },
    ),
    'owner',
  );
  assert.equal(graphStep(preview, 'hosting').state, 'done');
  assert.match(graphStep(preview, 'hosting').detail, /acme\.test/);

  // Recorded connection + live grant covering the account: done, and it names the account.
  const adopted = graphFacts(
    { solutions: '["web"]', deploy_target: deployTarget({ connectionId: 5, accountId: ACCOUNT_ID }) },
    { ownerCloudflare: [liveGrant()] },
  );
  const doneStep = graphStep(deriveOnboarding(adopted, 'owner'), 'hosting');
  assert.equal(doneStep.state, 'done');
  assert.equal(doneStep.reasonCode, null);
  assert.match(doneStep.detail, /Acme Ltd/);
  assert.match(doneStep.detail, new RegExp(ACCOUNT_ID));
  assert.match(doneStep.detail, /branch main/);

  // Lapsed grant: error, never "adopted", with a reconnect control and copy.
  const lapsed = graphStep(
    deriveOnboarding(
      graphFacts(
        { solutions: '["web"]', deploy_target: deployTarget({ connectionId: 5, accountId: ACCOUNT_ID }) },
        { ownerCloudflare: [liveGrant({ lapsed: true })] },
      ),
      'owner',
    ),
    'hosting',
  );
  assert.equal(lapsed.state, 'error');
  assert.equal(lapsed.reasonCode, 'grant_lapsed');
  assert.match(lapsed.detail, /expired/);
  assert.equal(lapsed.actions?.some((a) => a.id === 'reconnect_cloudflare'), true);
  assert.match(lapsed.steps.join(' '), /Connect Cloudflare/);

  // Revoked grant.
  const revoked = graphStep(
    deriveOnboarding(
      graphFacts(
        { solutions: '["web"]', deploy_target: deployTarget({ connectionId: 5, accountId: ACCOUNT_ID }) },
        { ownerCloudflare: [liveGrant({ revoked: true })] },
      ),
      'owner',
    ),
    'hosting',
  );
  assert.equal(revoked.state, 'error');
  assert.equal(revoked.reasonCode, 'grant_lapsed');
  assert.match(revoked.detail, /removed/);

  // Live grant that no longer covers the recorded account.
  const mismatched = graphStep(
    deriveOnboarding(
      graphFacts(
        { solutions: '["web"]', deploy_target: deployTarget({ connectionId: 5, accountId: ACCOUNT_ID }) },
        { ownerCloudflare: [liveGrant({ accounts: [{ id: 'b'.repeat(32), name: 'Other' }] })] },
      ),
      'owner',
    ),
    'hosting',
  );
  assert.equal(mismatched.state, 'error');
  assert.equal(mismatched.reasonCode, 'account_mismatch');
  assert.match(mismatched.detail, /no longer covers/);

  // Grants not read (no owner yet): never claim they are gone.
  const unread = graphStep(
    deriveOnboarding(
      graphFacts({ solutions: '["web"]', deploy_target: deployTarget({ connectionId: 5, accountId: ACCOUNT_ID }) }),
      'owner',
    ),
    'hosting',
  );
  assert.notEqual(unread.state, 'done');
  assert.equal(unread.reasonCode, 'grant_unverified');

  // A project without web delivery has no hosting step at all.
  assert.equal(graphIds(deriveOnboarding(graphFacts({ solutions: '["shopify"]' }), 'owner')).includes('hosting'), false);
});

test('every ghapp reason gets its own reasonCode, honest state and a recovery control', () => {
  const expected: Record<string, { state: string; recovery: boolean }> = {
    connected: { state: 'done', recovery: false },
    no_repo: { state: 'todo', recovery: true },
    not_github_url: { state: 'error', recovery: true },
    repo_not_granted: { state: 'error', recovery: true },
    github_error: { state: 'error', recovery: true },
    no_owner: { state: 'blocked', recovery: true },
    owner_no_github: { state: 'warning', recovery: true },
    account_not_installed: { state: 'warning', recovery: true },
  };
  const reasons = Object.keys(expected);
  const details = new Set<string>();

  for (const reason of reasons) {
    const facts = graphFacts(
      {
        solutions: '["web"]',
        repo: 'https://github.com/acme/site',
        github_installation_id: 9,
        // Only the `no_owner` reason describes an ownerless project; the rest need
        // an owner so the owner gate does not rewrite their reason.
        owner_user_id: reason === 'no_owner' ? null : 'u-owner',
      },
      { githubDiag: githubDiag(reason) },
    );
    const admin = deriveOnboarding(facts, 'admin');
    const adminStep = graphStep(admin, 'github');
    assert.equal(adminStep.reasonCode, reason);
    assert.equal(adminStep.state, expected[reason].state, `admin/${reason}`);
    assert.ok(adminStep.detail.length > 0, `admin/${reason} needs copy`);
    assert.ok(adminStep.steps.length > 0, `admin/${reason} needs instructions`);
    assert.ok((adminStep.actions ?? []).length > 0, `admin/${reason} needs a recovery control`);
    details.add(adminStep.detail);

    // The same reason for a client: never a dead end — either a control or a
    // named blocker with the owner step's "Ask PTech" beside it.
    const client = deriveOnboarding(facts, 'member');
    const clientStep = graphStep(client, 'github');
    assert.equal(clientStep.reasonCode, reason, `member/${reason}`);
    if (reason !== 'connected') assert.notEqual(clientStep.state, 'done', `member/${reason}`);
    assert.ok(
      (clientStep.actions ?? []).length > 0 ||
        clientStep.blockedBy === 'owner' ||
        client.steps.some((s) => (s.actions ?? []).some((a) => a.id === 'ask_ptech')),
      `member/${reason} needs a way forward`,
    );
  }
  assert.equal(details.size, reasons.length, 'each GitHub reason needs its own copy');

  // The client's controls differ from the admin's on the same reason.
  const facts = graphFacts(
    { solutions: '["web"]', repo: 'https://github.com/acme/site', github_installation_id: 9 },
    { githubDiag: githubDiag('repo_not_granted') },
  );
  const adminIds = (graphStep(deriveOnboarding(facts, 'admin'), 'github').actions ?? []).map((a) => a.id);
  const clientIds = (graphStep(deriveOnboarding(facts, 'member'), 'github').actions ?? []).map((a) => a.id);
  assert.ok(adminIds.includes('grant_repo'));
  assert.ok(clientIds.includes('ask_owner'));
  assert.equal(clientIds.includes('grant_repo'), false, 'a client is never offered the GitHub App settings they do not own');
});

test('a failed verification is an error even with no detail, and credentials_changed says so', () => {
  const secrets = ['SHOPIFY_STORE_DOMAIN', 'SHOPIFY_ADMIN_TOKEN'];
  const failedNoDetail = graphStep(
    deriveOnboarding(
      graphFacts({ solutions: '["shopify"]' }, { secretNames: secrets, checks: [{ integration: 'shopify', ok: 0, detail: null, checked_at: 100 }] }),
      'admin',
    ),
    'integration:shopify',
  );
  assert.equal(failedNoDetail.state, 'error');
  assert.equal(failedNoDetail.reasonCode, 'verify_failed');

  const failedWithDetail = graphStep(
    deriveOnboarding(
      graphFacts({ solutions: '["shopify"]' }, { secretNames: secrets, checks: [{ integration: 'shopify', ok: 0, detail: '401 invalid token', checked_at: 100 }] }),
      'admin',
    ),
    'integration:shopify',
  );
  assert.equal(failedWithDetail.state, 'error');
  assert.match(failedWithDetail.detail, /401 invalid token/);

  const raced = graphStep(
    deriveOnboarding(
      graphFacts({ solutions: '["shopify"]' }, { secretNames: secrets, checks: [{ integration: 'shopify', ok: 0, detail: 'credentials_changed', checked_at: 100 }] }),
      'admin',
    ),
    'integration:shopify',
  );
  assert.equal(raced.reasonCode, 'credentials_changed');
  assert.match(raced.detail, /changed/i);

  const racedFlag = graphStep(
    deriveOnboarding(
      graphFacts({ solutions: '["shopify"]' }, { secretNames: secrets, credentialsChanged: ['shopify'], checks: [{ integration: 'shopify', ok: 1, detail: 'verified', checked_at: 100 }] }),
      'admin',
    ),
    'integration:shopify',
  );
  assert.equal(racedFlag.state, 'error');
  assert.equal(racedFlag.reasonCode, 'credentials_changed');

  const verified = graphStep(
    deriveOnboarding(
      graphFacts({ solutions: '["shopify"]' }, { secretNames: secrets, checks: [{ integration: 'shopify', ok: 1, detail: 'verified', checked_at: 100 }] }),
      'admin',
    ),
    'integration:shopify',
  );
  assert.equal(verified.state, 'done');
  assert.equal(verified.verifiedAt, 100);

  const stored = graphStep(
    deriveOnboarding(graphFacts({ solutions: '["shopify"]' }, { secretNames: secrets }), 'admin'),
    'integration:shopify',
  );
  assert.equal(stored.state, 'warning');
  assert.equal(stored.reasonCode, 'unverified');
});

test('progress counts only truly done steps and reports skipped separately', () => {
  const d = deriveOnboarding(
    graphFacts(
      { solutions: '["mobile-cross"]' },
      { skippedSteps: ['integration:expo', 'pipelines'] },
    ),
    'owner',
  );
  // Solutions done, GitHub open; expo and pipelines skipped, not done.
  assert.equal(graphStep(d, 'integration:expo').state, 'skipped');
  assert.equal(graphStep(d, 'pipelines').state, 'skipped');
  const countable = d.steps.filter((s) => s.id !== 'ready');
  assert.equal(d.progress.done, countable.filter((s) => s.state === 'done').length);
  assert.equal(d.progress.done, 1);
  assert.equal(d.progress.skipped, 2);
  assert.equal(d.progress.total, countable.length);
  assert.equal(d.progress.done + d.progress.skipped < d.progress.total, true);
  assert.equal(d.progress.percent, Math.round((1 / (countable.length - 2)) * 100));
  assert.equal(d.progress.ready, false);
  assert.equal(d.progress.requiredDone, 1);
  assert.equal(d.progress.requiredTotal, 2);

  // Skips are pruned against the current solutions before they are counted.
  const stale = deriveOnboarding(
    graphFacts({ solutions: '["web"]' }, { skippedSteps: ['integration:expo', 'pipelines'] }),
    'owner',
  );
  assert.equal(stale.progress.skipped, 0);
});

test('pruneSkippedSteps keeps only ids the solutions can still have, and step ids agree with the graph', () => {
  assert.deepEqual(pruneSkippedSteps(['integration:expo', 'pipelines', 'integration:shopify', 'nonsense'], ['mobile-cross']), [
    'integration:expo',
    'pipelines',
  ]);
  assert.deepEqual(pruneSkippedSteps(['integration:expo', 'pipelines'], ['web']), []);
  assert.deepEqual(pruneSkippedSteps(['integration:expo', 'integration:expo'], ['mobile-cross']), ['integration:expo']);
  assert.deepEqual(pruneSkippedSteps([], ['web']), []);

  for (const solutions of [['web'], ['mobile-cross'], ['shopify'], ['ai-workspace'], []]) {
    const derived = deriveOnboarding(graphFacts({ solutions: JSON.stringify(solutions) }), 'admin');
    assert.deepEqual(
      graphIds(derived).filter((id) => id !== 'owner'),
      onboardingStepIdsFor(solutions).filter((id) => id !== 'owner'),
      `step ids for ${JSON.stringify(solutions)}`,
    );
  }
});

test('trusted developers get an honest read-only graph, and intake state is reported', () => {
  const facts = graphFacts({ solutions: '["web"]' }, { intakeState: 'working' });
  const dev = deriveOnboarding(facts, 'trusted_dev');
  assert.equal(dev.viewer, 'trusted_dev');
  assert.equal(dev.readOnly, true);
  assert.equal(dev.intakeState, 'working');
  for (const step of dev.steps) {
    assert.deepEqual(step.actions ?? [], [], `${step.id} must offer no control to a read-only viewer`);
    assert.equal(step.actor, 'owner', `${step.id} must name who is really responsible`);
  }
  assert.equal(deriveOnboarding(graphFacts(), 'trusted_dev').intakeState, 'idle');
  assert.equal(deriveOnboarding(graphFacts(), 'client').viewer, 'owner', "'client' still maps onto the v2 enum");
});

/* ——————————————————————— Onboarding v2: state, writes and the owner's grants ——————————————————————— */

const githubDeps = {
  getGitHubToken: async () => ({ token: 'ghs_test' }),
  fetchImpl: (async (input: any) =>
    String(input).includes('/repos/acme/site')
      ? json({ full_name: 'acme/site', default_branch: 'main' })
      : json({}, 404)) as typeof fetch,
};

function seedReadyProject(sql: DatabaseSync): void {
  sql.exec(`
    INSERT INTO users (id, email, role, created_at, verified_at) VALUES
      ('u-client', 'owner@acme.test', 'client', 100, 100);
    INSERT INTO github_installations (id, user_id, account_login, account_type, repository_selection, created_at, updated_at) VALUES
      (9, 'u-client', 'acme', 'User', 'all', 100, 200);
    INSERT INTO projects (id, slug, name, kind, repo, repo_kind, solutions, owner_user_id, github_installation_id, deploy_target, created_at) VALUES
      ('p-ready', 'ready', 'Ready Project', 'existing', 'https://github.com/acme/site', 'repo', '["web"]', 'u-client', 9, '${deployTarget()}', 100);
  `);
}

function onboardingStateRow(sql: DatabaseSync, projectId: string) {
  return sql.prepare('SELECT current_step, dismissed, skipped_steps, completed_at, updated_at FROM project_onboarding_state WHERE project_id = ?')
    .get(projectId) as any;
}

test('a GET never writes onboarding state or stamps completed_at', async () => {
  __resetOnboardingCacheForTests();
  const { sql, env } = sqliteEnv();
  seedReadyProject(sql);

  const snap = await buildProjectOnboarding(env, 'p-ready', 'admin', githubDeps);
  assert.ok(snap);
  assert.equal(snap.progress.ready, true);
  assert.equal(snap.state.completedAt, null);

  // Rule 4: reading the guide twice leaves the tables empty. The old code stamped
  // `completed_at` from inside the GET.
  await buildProjectOnboarding(env, 'p-ready', 'admin', githubDeps);
  assert.equal((sql.prepare('SELECT count(*) AS n FROM project_onboarding_state').get() as any).n, 0);
  assert.equal((sql.prepare('SELECT count(*) AS n FROM onboarding_view').get() as any).n, 0);

  // Only the write handler after a facts change stamps it.
  const stamped = await afterProjectFactsChanged(env, 'p-ready', githubDeps);
  assert.equal(stamped?.ready, true);
  assert.equal(stamped?.changed, true);
  assert.ok(onboardingStateRow(sql, 'p-ready').completed_at);
});

test('afterProjectFactsChanged stamps completion once and clears it when a required step regresses', async () => {
  __resetOnboardingCacheForTests();
  const { sql, env } = sqliteEnv();
  seedReadyProject(sql);

  const first = await afterProjectFactsChanged(env, 'p-ready', githubDeps);
  assert.equal(first?.ready, true);
  assert.equal(first?.changed, true);
  const stampedAt = onboardingStateRow(sql, 'p-ready').completed_at;
  assert.ok(stampedAt);

  // A second caller (e.g. two concurrent writes) cannot re-stamp it.
  const second = await afterProjectFactsChanged(env, 'p-ready', githubDeps);
  assert.equal(second?.ready, true);
  assert.equal(second?.changed, false);
  assert.equal(onboardingStateRow(sql, 'p-ready').completed_at, stampedAt);

  // Rule 4: losing the hosting target makes a required step regress, so the
  // project is no longer complete and completion must be withdrawn.
  sql.exec("UPDATE projects SET deploy_target = NULL WHERE id = 'p-ready'");
  const regressed = await afterProjectFactsChanged(env, 'p-ready', githubDeps);
  assert.equal(regressed?.ready, false);
  assert.equal(onboardingStateRow(sql, 'p-ready').completed_at, null);

  // A project that was never ready stays unstamped.
  await afterProjectFactsChanged(env, 'p-ready', githubDeps);
  assert.equal(onboardingStateRow(sql, 'p-ready').completed_at, null);
});

test('guide state is per person, and a step that leaves the graph is announced', async () => {
  __resetOnboardingCacheForTests();
  const { sql, env } = sqliteEnv();
  sql.exec(`
    INSERT INTO users (id, email, role, created_at, verified_at) VALUES
      ('u-admin', 'malipetek@gmail.com', 'admin', 100, 100),
      ('u-client', 'owner@acme.test', 'client', 100, 100);
    INSERT INTO github_installations (id, user_id, account_login, account_type, repository_selection, created_at, updated_at) VALUES
      (9, 'u-client', 'acme', 'User', 'all', 100, 200);
    INSERT INTO projects (id, slug, name, kind, repo, repo_kind, solutions, owner_user_id, github_installation_id, created_at) VALUES
      ('p-shop', 'shop', 'Shop', 'existing', 'https://github.com/acme/site', 'repo', '["shopify"]', 'u-client', 9, 100);
  `);

  // The operator opens the Shopify step and collapses their guide.
  await updateOnboardingState(env, 'p-shop', { currentStep: 'integration:shopify', dismissed: true }, { userId: 'u-admin' });
  const adminSnap = await buildProjectOnboarding(env, 'p-shop', 'admin', githubDeps, { userId: 'u-admin' });
  assert.equal(adminSnap?.activeStepId, 'integration:shopify');
  assert.equal(adminSnap?.state.currentStep, 'integration:shopify');
  assert.equal(adminSnap?.state.dismissed, true);
  assert.equal(adminSnap?.notice, null);

  // Rule 5: the client's card is not collapsed by the operator's click.
  const clientSnap = await buildProjectOnboarding(env, 'p-shop', 'client', githubDeps, { userId: 'u-client' });
  assert.equal(clientSnap?.viewer, 'owner');
  assert.equal(clientSnap?.state.dismissed, false);
  assert.equal(clientSnap?.state.currentStep, null);
  // They get their own derived position, never the operator's persisted one.
  assert.equal(clientSnap?.activeStepId, clientSnap?.nextStepId);

  // Rule 6: the solutions change removes Shopify; the person who had it open is told.
  sql.exec("UPDATE projects SET solutions = '[\"web\"]' WHERE id = 'p-shop'");
  await pruneOnboardingStateForSolutions(env, 'p-shop', ['web']);
  const after = await buildProjectOnboarding(env, 'p-shop', 'admin', githubDeps, { userId: 'u-admin' });
  assert.equal(after?.notice, 'step_removed');
  assert.equal(after?.state.currentStep, null);
  assert.equal(after?.activeStepId, after?.nextStepId);
  assert.equal(after?.steps.some((s) => s.id === 'integration:shopify'), false);
});

test('pruneOnboardingStateForSolutions drops skipped steps the new solutions cannot have', async () => {
  __resetOnboardingCacheForTests();
  const { sql, env } = sqliteEnv();
  sql.exec(`
    INSERT INTO projects (id, slug, name, kind, solutions, created_at) VALUES
      ('p-skip', 'skip', 'Skip', 'existing', '["mobile-cross"]', 100);
    INSERT INTO project_onboarding_state (project_id, current_step, dismissed, skipped_steps, completed_at, updated_at) VALUES
      ('p-skip', 'pipelines', 0, '["integration:expo","pipelines","integration:shopify","not-a-step"]', NULL, 100);
  `);

  const kept = await pruneOnboardingStateForSolutions(env, 'p-skip', ['mobile-cross']);
  assert.deepEqual(kept.skippedSteps, ['integration:expo', 'pipelines']);
  assert.deepEqual(kept.removed, ['integration:shopify', 'not-a-step']);
  assert.deepEqual(JSON.parse(onboardingStateRow(sql, 'p-skip').skipped_steps), ['integration:expo', 'pipelines']);

  const dropped = await pruneOnboardingStateForSolutions(env, 'p-skip', ['web']);
  assert.deepEqual(dropped, { skippedSteps: [], removed: ['integration:expo', 'pipelines'] });
  assert.deepEqual(JSON.parse(onboardingStateRow(sql, 'p-skip').skipped_steps), []);
});

test('an adopted Cloudflare site reads done only while the owner grant is live', async () => {
  __resetOnboardingCacheForTests();
  const { sql, env } = sqliteEnv();
  const accounts = JSON.stringify([{ id: ACCOUNT_ID, name: 'Acme Ltd' }]);
  sql.exec(`
    INSERT INTO users (id, email, role, created_at, verified_at) VALUES
      ('u-client', 'owner@acme.test', 'client', 100, 100);
    INSERT INTO projects (id, slug, name, kind, solutions, owner_user_id, deploy_target, created_at) VALUES
      ('p-cf', 'cf', 'CF', 'existing', '["web"]', 'u-client', '${deployTarget({ connectionId: 5, accountId: ACCOUNT_ID })}', 100);
    INSERT INTO cloudflare_connections (id, user_id, accounts, scopes, access_enc, refresh_enc, expires_at, created_at, updated_at) VALUES
      (5, 'u-client', '${accounts}', 'zone.read', 'enc', 'refresh', NULL, 100, 100);
  `);

  const live = await buildProjectOnboarding(env, 'p-cf', 'client');
  assert.ok(live);
  const adopted = live.steps.find((s) => s.id === 'hosting')!;
  assert.equal(adopted.state, 'done');
  assert.match(adopted.detail, /Acme Ltd/);
  assert.match(adopted.detail, new RegExp(ACCOUNT_ID));

  // Revoked: error with reconnect copy, never "adopted".
  sql.exec('UPDATE cloudflare_connections SET revoked_at = 500 WHERE id = 5');
  const revoked = (await buildProjectOnboarding(env, 'p-cf', 'client'))?.steps.find((s) => s.id === 'hosting')!;
  assert.equal(revoked.state, 'error');
  assert.equal(revoked.reasonCode, 'grant_lapsed');
  assert.match(revoked.detail, /removed/);

  // Lapsed OAuth grant (no refresh token, past expiry).
  sql.exec('UPDATE cloudflare_connections SET revoked_at = NULL, refresh_enc = NULL, expires_at = 50 WHERE id = 5');
  const lapsed = (await buildProjectOnboarding(env, 'p-cf', 'client'))?.steps.find((s) => s.id === 'hosting')!;
  assert.equal(lapsed.state, 'error');
  assert.equal(lapsed.reasonCode, 'grant_lapsed');
  assert.match(lapsed.detail, /expired/);
  assert.equal(lapsed.actions?.some((a) => a.id === 'reconnect_cloudflare'), true);
});

test('a trusted developer membership resolves to an honest read-only graph', async () => {
  __resetOnboardingCacheForTests();
  const { sql, env } = sqliteEnv();
  sql.exec(`
    INSERT INTO users (id, email, role, created_at, verified_at) VALUES
      ('u-client', 'owner@acme.test', 'client', 100, 100),
      ('u-dev', 'dev@vendor.test', 'client', 100, 100);
    INSERT INTO projects (id, slug, name, kind, solutions, owner_user_id, created_at) VALUES
      ('p-dev', 'dev', 'Dev', 'existing', '["shopify"]', 'u-client', 100);
    INSERT INTO project_memberships (project_id, user_id, member_type, granted_by, created_at) VALUES
      ('p-dev', 'u-dev', 'trusted_developer', 'u-client', 100);
  `);

  const dev = await buildProjectOnboarding(env, 'p-dev', 'client', {}, { userId: 'u-dev' });
  assert.ok(dev);
  assert.equal(dev.viewer, 'trusted_dev');
  assert.equal(dev.readOnly, true);
  for (const step of dev.steps) assert.deepEqual(step.actions ?? [], [], `${step.id} offers a control to a read-only viewer`);

  const owner = await buildProjectOnboarding(env, 'p-dev', 'client', {}, { userId: 'u-client' });
  assert.equal(owner?.viewer, 'owner');
  assert.equal(owner?.readOnly, false);
});
