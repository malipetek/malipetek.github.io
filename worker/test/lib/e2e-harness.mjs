/*
 * Reusable end-to-end harness for the portal Worker.
 *
 * It gives a test one clean world, and takes it down afterwards:
 *
 *   const h = await startHarness();
 *   const { session } = h.account('client@example.com');   // direct D1 seed
 *   const r = await h.call('/portal/me', { auth: session });
 *   h.fake.addRepo('ClientAcct/site', { private: true });
 *   h.fake.addInstallation({ id: 1, account: 'ClientAcct' });
 *   const mail = await h.mailOutbox({ to: 'client@example.com' });
 *   await h.stop();
 *
 * What it owns:
 *
 *   - a throwaway state folder (its own D1, KV, rate limits and email store),
 *     migrated with `wrangler d1 migrations apply --local --persist-to`;
 *   - the real Worker, through `vite dev`, on a free port (`/health` must
 *     answer before `startHarness` resolves);
 *   - direct SQL seeding/reading against the same D1 from outside the Worker;
 *   - one deterministic fake HTTP server behind the seams the Worker already
 *     has: `GH_API_BASE` (GitHub App API), `CLOUDFLARE_OAUTH_BASE` and
 *     `CLOUDFLARE_API_BASE`/`CF_API_BASE` (Cloudflare OAuth, accounts, Pages,
 *     Workers, zones, DNS), and `DEEPSEEK_API_BASE` (scripted tool calls);
 *   - the mail outbox, read from the local email store the `send_email`
 *     bindings write to (`X_LOCAL_EXPLORER=true` exposes it on the same server).
 *
 * Nothing leaves this machine. Every URL the Worker calls is a variable the
 * harness sets, never a real provider.
 */
import { execFileSync, spawn } from 'node:child_process';
import { createHash, generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
/** The `worker/` package root (this file lives in `worker/test/lib`). */
export const WORKER_DIR = dirname(dirname(HERE));
/** The repository root. */
export const REPO_DIR = dirname(WORKER_DIR);
/** The D1 database the Worker binds as `DB` (worker/wrangler.jsonc). */
export const DB_NAME = 'malipetek-portal';
/** The Worker's Cloudflare name, for logs and the explorer's `worker=` filter. */
export const WORKER_NAME = 'ptechsolutions-intercom';
/** Cloudflare's always-pass Turnstile test token. */
export const DUMMY_TURNSTILE = 'XXXX.DUMMY.TOKEN.XXXX';

/** The fake Cloudflare OAuth client every harness run registers. */
export const CF_CLIENT = { id: 'e2e-cf-client', secret: 'e2e-cf-secret' };
/** The fake Cloudflare access token an OAuth exchange returns. */
export const CF_ACCESS_TOKEN = 'cf-access-secret';
/** A fake Cloudflare account API token some tests store as a project secret. */
export const CF_API_TOKEN = 'cf-api-token-0123456789';
/** The fake DeepSeek key the Worker sends to the fake model. */
export const DEEPSEEK_KEY = 'e2e-deepseek';

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** A port nothing listens on yet. */
export function freePort() {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

/* —————————————————————— the fake control plane —————————————————————— */

/** The mutable state behind the fake server. Tests read and seed it directly. */
export function fakeState(overrides = {}) {
  return {
    github: {
      /** The GitHub App id the app JWT must be issued for (informational; the fake accepts any valid JWT). */
      appId: '12345',
      user: { login: 'malipetek', id: 1000, name: 'Malipetek', type: 'User' },
      /** `{ id, account, accountType, repositorySelection, repositories: ['owner/name'], userLogin }` */
      installations: [],
      /** `Map<lowercased owner/name, repo>`; see `fake.addRepo`. */
      repos: new Map(),
      /** `Map<lowercased owner/name, Map<path, { content, sha }>>` for contents reads. */
      files: new Map(),
      pulls: [],
      requests: [],
      tokens: new Map(),
      ...overrides.github,
    },
    cloudflare: {
      accounts: [{ id: 'acc-1', name: 'Rosa Florist LLC' }],
      pages: [],
      workers: [],
      zones: [],
      domains: [],
      workersSubdomain: 'e2e-sub',
      oauth: { ...CF_CLIENT, accessToken: CF_ACCESS_TOKEN, goodCode: 'good-code' },
      apiTokens: [CF_API_TOKEN],
      revoked: [],
      uploads: [],
      deploys: [],
      requests: [],
      ...overrides.cloudflare,
    },
    deepseek: {
      /** `[{ name, arguments }]`: one scripted tool call per request, in order. */
      toolCalls: [],
      /** `(ask, state) => response body | null` for full control. */
      onTools: null,
      /** `(ask, state) => response body | null` for plain completions. */
      onText: null,
      calls: [],
      ...overrides.deepseek,
    },
  };
}

const readBody = (req) =>
  new Promise((resolve) => {
    let raw = '';
    req.on('data', (chunk) => (raw += chunk));
    req.on('end', () => resolve(raw));
  });

/** JSON when it looks like JSON (the Worker does not always set a type), a form otherwise. */
function parseBody(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return {};
  if (text.startsWith('{') || text.startsWith('[')) {
    try {
      return JSON.parse(text);
    } catch {
      return {};
    }
  }
  if (text.includes('=') && !text.includes('\u0000')) {
    try {
      return Object.fromEntries(new URLSearchParams(text));
    } catch {
      return {};
    }
  }
  return {};
}

const bearer = (req) => String(req.headers.authorization ?? '').replace(/^Bearer\s+/i, '');

/** A signed-shape JWT the fake can inspect (it does not verify the signature). */
function jwtPayload(token) {
  const parts = String(token ?? '').split('.');
  if (parts.length !== 3) return null;
  try {
    return JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
  } catch {
    return null;
  }
}

const says = (value, text) => String(value ?? '').toLowerCase() === String(text).toLowerCase();
const ok = (result, extra = {}) => ({ success: true, result, errors: [], messages: [], ...extra });

/**
 * The fake GitHub App + Cloudflare + DeepSeek server.
 *
 * `fake.state` is the mutable store; the helpers below seed it. Every request
 * is recorded in `state.*.requests`, so a test can assert what was called.
 */
export async function startFakeHttpServer({ state = fakeState() } = {}) {
  const server = http.createServer((req, res) => {
    void handle(req, res, state);
  });
  server.unref();
  const port = await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
  const url = `http://127.0.0.1:${port}`;

  const fake = {
    port,
    url,
    state,
    /** `base` the Worker uses for its GitHub App calls. */
    githubBase: `${url}/github`,
    /** `base` env for the Cloudflare API. */
    cloudflareApiBase: `${url}/client/v4`,
    /** `base` env for the Cloudflare OAuth endpoints. */
    cloudflareOauthBase: url,
    /** `base` env for DeepSeek. */
    deepseekBase: `${url}/deepseek`,
    close: () => new Promise((resolve) => server.close(() => resolve())),

    /** Record a repo the App can see (`owner/name`). */
    addRepo(fullName, { private: repoPrivate = true, defaultBranch = 'main' } = {}) {
      const [owner, name] = String(fullName).split('/');
      const repo = {
        id: state.github.repos.size + 1,
        name,
        full_name: `${owner}/${name}`,
        owner: { login: owner },
        private: repoPrivate,
        default_branch: defaultBranch,
      };
      state.github.repos.set(`${owner}/${name}`.toLowerCase(), repo);
      return repo;
    },

    /** Record an installation; `repositories` is `[]` for "all repositories". */
    addInstallation({ id = 1, account = 'malipetek', accountType = 'User', repositorySelection = 'all', repositories = [], userLogin = null } = {}) {
      const installation = { id, account, accountType, repositorySelection, repositories, userLogin };
      state.github.installations.push(installation);
      return installation;
    },

    /** Seed a Pages project (as `listPages` reads it). */
    addPagesProject({ name, subdomain = null, productionBranch = 'main', domains = [], source = null }) {
      const project = { name, subdomain: subdomain ?? `${name}.pages.dev`, production_branch: productionBranch, domains, ...(source ? { source } : {}) };
      state.cloudflare.pages.push(project);
      return project;
    },

    /** Seed a Worker script (as `listWorkers` reads it). */
    addWorkerScript(name, modifiedOn = '2026-01-01T00:00:00Z') {
      const script = { id: name, modified_on: modifiedOn };
      state.cloudflare.workers.push(script);
      return script;
    },

    /** Seed a Worker custom domain (`listDomains` reads it as a Worker). */
    addWorkerDomain(hostname, service) {
      const domain = { hostname, service, zone_name: String(hostname).split('.').slice(-2).join('.') };
      state.cloudflare.domains.push(domain);
      return domain;
    },

    /** Seed a zone with its Worker routes and DNS records. */
    addZone({ id, name, routes = [], dns = [] }) {
      const zone = { id, name, routes, dns };
      state.cloudflare.zones.push(zone);
      return zone;
    },

    /** `[{ name, arguments }]`: scripted tool calls, one per model request. */
    queueToolCalls(calls) {
      state.deepseek.toolCalls.push(...calls);
      return calls;
    },
  };
  return fake;
}

async function handle(req, res, state) {
  const url = new URL(req.url ?? '/', 'http://localhost');
  const path = url.pathname;
  const method = req.method ?? 'GET';
  const body = method === 'GET' || method === 'HEAD' ? {} : parseBody(await readBody(req));

  const json = (status, data) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(data));
  };

  try {
    /* ————————————————————— GitHub App API ————————————————————— */
    if (path.startsWith('/github/')) {
      const apiPath = path.slice('/github'.length);
      state.github.requests.push({ method, path: apiPath, body });
      return handleGitHub({ req, res, json, method, path: apiPath, body, state });
    }

    /* ————————————————————— Cloudflare OAuth ————————————————————— */
    if (method === 'POST' && path === '/oauth2/token') {
      const form = new URLSearchParams(body);
      const { oauth } = state.cloudflare;
      const basic = `Basic ${Buffer.from(`${oauth.id}:${oauth.secret}`).toString('base64')}`;
      if (req.headers.authorization !== basic) return json(401, { error: 'invalid_client' });
      if (form.get('grant_type') === 'authorization_code' && form.get('code') === oauth.goodCode && /\/portal\/cloudflare\/callback$/.test(form.get('redirect_uri') ?? '')) {
        return json(200, {
          access_token: oauth.accessToken,
          refresh_token: 'cf-refresh-secret',
          expires_in: 3600,
          scope:
            'account-settings.read memberships.read user-details.read workers-scripts.edit workers-scripts.admin workers-routes.write zone.read dns.write page.read page.write offline_access',
        });
      }
      if (form.get('grant_type') === 'refresh_token' && form.get('refresh_token') === 'cf-refresh-secret') {
        return json(200, { access_token: oauth.accessToken, refresh_token: 'cf-refresh-secret', expires_in: 3600, scope: 'workers-scripts.edit zone.read' });
      }
      return json(400, { error: 'invalid_grant' });
    }
    if (method === 'POST' && path === '/oauth2/revoke') {
      state.cloudflare.revoked.push(new URLSearchParams(body).get('token'));
      return json(200, {});
    }

    /* ————————————————————— Cloudflare API ————————————————————— */
    if (path.startsWith('/client/v4/')) {
      const apiPath = path.slice('/client/v4'.length);
      state.cloudflare.requests.push({ method, path: apiPath, body });
      return handleCloudflare({ req, res, json, method, path: apiPath, body, state });
    }

    /* ————————————————————— DeepSeek ————————————————————— */
    if (method === 'POST' && path === '/deepseek/chat/completions') {
      if (bearer(req) !== DEEPSEEK_KEY) return json(401, {});
      const ask = body;
      state.deepseek.calls.push(ask);
      const reply = chooseDeepSeekReply(ask, state);
      return json(200, reply);
    }

    if (method === 'GET' && path === '/health') return json(200, { ok: true });
    return json(404, { error: 'not_found', path });
  } catch (error) {
    return json(500, { error: String(error?.message ?? error) });
  }
}

function handleGitHub({ req, json, method, path, body, state }) {
  const gh = state.github;
  const token = bearer(req);
  const payload = jwtPayload(token);

  const installationToken = (id) => {
    const installation = gh.installations.find((i) => i.id === Number(id));
    if (!installation) return null;
    const minted = `ghs_${installation.id}_${gh.tokens.size + 1}`;
    gh.tokens.set(minted, installation.id);
    return minted;
  };

  // POST /app/installations/:id/access_tokens — an installation token for the App.
  const accessTokens = /^\/app\/installations\/(\d+)\/access_tokens$/.exec(path);
  if (method === 'POST' && accessTokens) {
    if (!payload) return json(401, { message: 'A JSON web token is required.' });
    const installation = gh.installations.find((i) => i.id === Number(accessTokens[1]));
    if (!installation) return json(404, { message: 'Not Found' });
    const wanted = Array.isArray(body.repositories) ? body.repositories : [];
    // GitHub accepts a bare repo name here; ghapp passes `parts.name`.
    const granted = (repo) =>
      installation.repositorySelection === 'all' ||
      installation.repositories.some((r) => says(r, repo) || says(String(r).split('/').pop(), repo));
    if (wanted.length && !wanted.every(granted)) return json(422, { message: 'Repository not accessible' });
    const minted = installationToken(installation.id);
    return json(201, { token: minted, expires_at: new Date(Date.now() + 3600_000).toISOString(), permissions: body.permissions ?? {} });
  }

  // GET /app/installations(/:id) — the App lists its installations.
  if (method === 'GET' && path === '/app/installations') {
    if (!payload) return json(401, { message: 'A JSON web token is required.' });
    return json(
      200,
      gh.installations.map((i) => ({
        id: i.id,
        account: { login: i.account, type: i.accountType },
        repository_selection: i.repositorySelection,
      })),
    );
  }
  const installationById = /^\/app\/installations\/(\d+)$/.exec(path);
  if (method === 'GET' && installationById) {
    if (!payload) return json(401, { message: 'A JSON web token is required.' });
    const installation = gh.installations.find((i) => i.id === Number(installationById[1]));
    if (!installation) return json(404, { message: 'Not Found' });
    return json(200, {
      id: installation.id,
      account: { login: installation.account, type: installation.accountType },
      repository_selection: installation.repositorySelection,
    });
  }

  /* Installation tokens (ghs_…) reach the repos the installation grants; a
     user token (ghu_…) reaches whatever the fake user can see. */
  const installationOfToken = gh.tokens.get(token) ?? null;
  const installation = installationOfToken ? gh.installations.find((i) => i.id === installationOfToken) : null;
  const authed = Boolean(installation || (token && !token.startsWith('ghs_')) || payload);
  if (!authed) return json(401, { message: 'Requires authentication' });

  const repoMatch = /^\/repos\/([^/]+)\/([^/]+)(\/.*)?$/.exec(path);
  if (repoMatch) {
    const [, owner, name, rest = ''] = repoMatch;
    const full = `${owner}/${name}`.toLowerCase();
    const repo = gh.repos.get(full) ?? null;
    if (installation && installation.repositorySelection !== 'all' && !installation.repositories.some((r) => says(r, full))) {
      return json(404, { message: 'Not Found' });
    }

    if (rest === '' && method === 'GET') {
      if (!repo) return json(404, { message: 'Not Found' });
      return json(200, repo);
    }

    if (rest === '' && method === 'POST') {
      return json(422, { message: 'Repository creation belongs to /user/repos or /orgs/:owner/repos.' });
    }

    if (rest.startsWith('/contents')) {
      if (!repo) return json(404, { message: 'Not Found' });
      const file = (gh.files.get(full) ?? new Map()).get(rest.replace(/^\/contents\/?/, '') || '.');
      if (!file) return json(404, { message: 'Not Found' });
      return json(200, { name: file.name ?? 'file', path: file.path ?? '', type: 'file', encoding: 'base64', content: Buffer.from(file.content ?? '').toString('base64') });
    }

    if (rest === '/pulls' && method === 'GET') {
      return json(200, gh.pulls.filter((p) => says(p.base?.repo?.full_name ?? `${owner}/${name}`, `${owner}/${name}`)));
    }
    if (rest === '/pulls' && method === 'POST') {
      const pull = {
        number: gh.pulls.length + 1,
        title: body.title ?? '',
        head: { ref: body.head ?? '', sha: 'e2e-head', repo: { full_name: `${owner}/${name}` } },
        base: { ref: body.base ?? 'main', sha: 'e2e-base', repo: { full_name: `${owner}/${name}` } },
        state: 'open',
        html_url: `https://github.com/${owner}/${name}/pull/${gh.pulls.length + 1}`,
        mergeable: true,
      };
      gh.pulls.push(pull);
      return json(201, pull);
    }
    const pullMatch = /^\/pulls\/(\d+)$/.exec(rest);
    if (pullMatch) {
      const pull = gh.pulls.find((p) => p.number === Number(pullMatch[1]));
      if (!pull) return json(404, { message: 'Not Found' });
      if (method === 'GET') return json(200, pull);
      if (method === 'PATCH') {
        Object.assign(pull, body);
        return json(200, pull);
      }
    }
    const mergeMatch = /^\/pulls\/(\d+)\/merge$/.exec(rest);
    if (method === 'PUT' && mergeMatch) {
      const pull = gh.pulls.find((p) => p.number === Number(mergeMatch[1]));
      if (!pull) return json(404, { message: 'Not Found' });
      pull.merged = true;
      return json(200, { merged: true, sha: 'e2e-merge' });
    }
    return json(404, { message: 'Not Found' });
  }

  // Creating a repo: POST /user/repos or POST /orgs/:owner/repos.
  if (method === 'POST' && path === '/user/repos') {
    return createRepo(gh, gh.user.login, body, json);
  }
  const orgRepo = /^\/orgs\/([^/]+)\/repos$/.exec(path);
  if (method === 'POST' && orgRepo) {
    return createRepo(gh, orgRepo[1], body, json);
  }

  if (method === 'GET' && path === '/user') {
    return json(200, gh.user);
  }

  return json(404, { message: 'Not Found' });
}

function createRepo(gh, owner, body, json) {
  const name = String(body.name ?? '');
  if (!name) return json(422, { message: 'Repository name is required.' });
  const existing = gh.repos.get(`${owner}/${name}`.toLowerCase());
  if (existing) return json(422, { message: 'Repository creation failed: name already exists on this account.' });
  const repo = {
    id: gh.repos.size + 1,
    name,
    full_name: `${owner}/${name}`,
    owner: { login: owner },
    private: body.private !== false,
    default_branch: 'main',
  };
  gh.repos.set(`${owner}/${name}`.toLowerCase(), repo);
  return json(201, repo);
}

function handleCloudflare({ req, json, method, path, body, state }) {
  const cf = state.cloudflare;
  const token = bearer(req);
  const apiToken = cf.apiTokens.includes(token);

  if (method === 'GET' && path === '/user/tokens/verify') {
    if (!apiToken) return json(403, { success: false, errors: [{ message: 'Invalid API Token' }] });
    return json(200, ok({ status: 'active' }));
  }

  const accountMatch = /^\/accounts\/([^/]+)(\/.*)?$/.exec(path);
  const zonesMatch = /^\/zones(?:\?.*)?$/.exec(path);

  if (method === 'GET' && path === '/accounts') {
    if (!apiToken && token !== cf.oauth.accessToken) return json(403, { success: false });
    return json(200, ok(cf.accounts));
  }

  if (accountMatch) {
    const [, accountId, rest = ''] = accountMatch;
    // Asset uploads and script deploys carry the short-lived JWTs the session
    // minted, not the account token.
    const authed = apiToken || token === cf.oauth.accessToken || token === 'upload-jwt' || token === 'completion-jwt';
    if (!authed) return json(403, { success: false, errors: [{ message: 'Authentication error' }] });
    if (!cf.accounts.some((a) => a.id === accountId)) return json(404, { success: false, errors: [{ message: 'Account not found' }] });

    if (method === 'GET' && rest === '/workers/subdomain') return json(200, ok({ subdomain: cf.workersSubdomain }));
    if (method === 'GET' && rest === '/pages/projects') return json(200, ok(cf.pages));
    if (method === 'GET' && rest === '/workers/scripts') return json(200, ok(cf.workers));
    if (method === 'GET' && rest === '/workers/domains') return json(200, ok(cf.domains ?? []));

    // Workers deploy: the asset session, the upload and the script PUT.
    const session = /^\/workers\/scripts\/([^/]+)\/assets-upload-session$/.exec(rest);
    if (method === 'POST' && session) {
      const manifest = body?.manifest ?? {};
      const hashes = Object.values(manifest).map((file) => file.hash);
      cf.uploads.push({ script: session[1], hashes });
      return json(200, ok({ jwt: 'upload-jwt', buckets: hashes.length ? [hashes] : [] }));
    }
    if (method === 'POST' && rest === '/workers/assets/upload') {
      return json(201, ok({ jwt: 'completion-jwt' }));
    }
    const script = /^\/workers\/scripts\/([^/]+)$/.exec(rest);
    if (method === 'PUT' && script) {
      cf.deploys.push(script[1]);
      return json(200, ok({}));
    }
    const subdomain = /^\/workers\/scripts\/([^/]+)\/subdomain$/.exec(rest);
    if (method === 'POST' && subdomain) return json(200, ok({}));

    return json(404, { success: false, errors: [{ message: `No route for ${method} ${path}` }] });
  }

  if (zonesMatch) {
    if (!apiToken && token !== cf.oauth.accessToken) return json(403, { success: false });
    return json(200, ok(cf.zones.map(({ id, name }) => ({ id, name }))));
  }

  const zoneMatch = /^\/zones\/([^/]+)\/(workers\/routes|dns_records)$/.exec(path);
  if (zoneMatch && method === 'GET') {
    if (!apiToken && token !== cf.oauth.accessToken) return json(403, { success: false });
    const zone = cf.zones.find((z) => z.id === zoneMatch[1]);
    if (!zone) return json(404, { success: false });
    if (zoneMatch[2] === 'workers/routes') return json(200, ok(zone.routes ?? []));
    return json(200, ok(zone.dns ?? []));
  }

  return json(404, { success: false, errors: [{ message: `No route for ${method} ${path}` }] });
}

/** One deterministic model reply: a queued tool call, a handler, or the default. */
function chooseDeepSeekReply(ask, state) {
  const ds = state.deepseek;
  const toolCall = (name, args) => ({
    choices: [
      {
        message: {
          role: 'assistant',
          content: null,
          tool_calls: [{ id: `call-${ds.calls.length}`, type: 'function', function: { name, arguments: JSON.stringify(args) } }],
        },
      },
    ],
  });
  const content = (text) => ({ choices: [{ message: { role: 'assistant', content: text } }] });

  if (Array.isArray(ask.tools)) {
    if (ds.onTools) {
      const custom = ds.onTools(ask, state);
      if (custom) return custom;
    }
    if (ds.toolCalls.length) {
      const next = ds.toolCalls.shift();
      if (typeof next === 'function') return next(ask, state);
      return toolCall(next.name, next.arguments ?? {});
    }
    return defaultIntake(ask, toolCall, content);
  }

  if (ds.onText) {
    const custom = ds.onText(ask, state);
    if (custom) return custom;
  }
  return defaultTranslation(ask, content);
}

/**
 * The intake conversation the onboarding tests expect: a project, a site, and
 * a request, one tool call per pass, then a closing sentence.
 */
function defaultIntake(ask, toolCall, content) {
  const toolMessages = (ask.messages ?? []).filter((m) => m.role === 'tool');
  const results = toolMessages.map((m) => {
    try {
      return JSON.parse(m.content);
    } catch {
      return null;
    }
  });
  const project = results.map((r) => r?.project).filter(Boolean).at(-1);
  const hasSite = results.some((r) => r?.site);
  const filed = results.some((r) => r?.ticket);
  if (!project) return toolCall('create_project', { name: `E2E Intake ${Date.now() % 100000}`, what: 'A bakery', goal: 'Orders online', kind: 'new' });
  if (!hasSite) return toolCall('add_site', { projectId: project.id, name: 'Main', slug: `e2e-intake-${Date.now() % 100000}` });
  if (!filed) return toolCall('file_request', { projectId: project.id, title: 'Order online', body: 'Add an order form.' });
  return content('Set up the project and filed a request for Ali to approve.');
}

/** The translation bridge: "TR:" text is Turkish, the rest English. */
function defaultTranslation(ask, content) {
  const target = /into .+? \(([\w-]+)\)\./.exec(ask.messages?.[0]?.content ?? '')?.[1];
  const text = ask.messages?.[1]?.content ?? '';
  const source = String(text).startsWith('TR:') ? 'tr' : 'en';
  const out = source === target?.split('-')[0] ? text : `[${target}] ${text}`;
  return content(JSON.stringify({ source, text: out }));
}

/* —————————————————————— the Worker —————————————————————— */

/** Wrangler prints every migration; together they pass Node's 1 MB default and the child dies with ENOBUFS. */
const MAX_OUTPUT = 64 * 1024 * 1024;

/** Run the portal's D1 migrations into a throwaway state folder. */
export function migrateDatabase(stateDir, { kb = false } = {}) {
  execFileSync('npx', ['wrangler', 'd1', 'migrations', 'apply', DB_NAME, '--local', '--persist-to', stateDir], { cwd: WORKER_DIR, stdio: 'pipe', maxBuffer: MAX_OUTPUT });
  if (kb) {
    execFileSync('npx', ['wrangler', 'd1', 'execute', 'KB_DB', '--local', '--persist-to', stateDir, '--file', join(WORKER_DIR, 'test', 'kb-schema.sql')], {
      cwd: WORKER_DIR,
      stdio: 'pipe',
      maxBuffer: MAX_OUTPUT,
    });
  }
}

/** Direct SQL against the test D1 (from outside the Worker). */
export function sqlTools(stateDir) {
  const base = ['wrangler', 'd1', 'execute', DB_NAME, '--local', '--persist-to', stateDir];
  const run = (args, { json = false } = {}) => {
    let last;
    // A second process on the SQLite file can meet the dev server's lock.
    for (let attempt = 0; attempt < 4; attempt += 1) {
      try {
        const out = execFileSync('npx', [...base, ...(json ? ['--json'] : []), ...args], { cwd: WORKER_DIR, stdio: 'pipe', maxBuffer: MAX_OUTPUT });
        return out;
      } catch (error) {
        last = error;
        execFileSync('sleep', [String(0.5 * (attempt + 1))]);
      }
    }
    throw new Error(`sql failed after retries: ${String(last?.stderr ?? last).slice(-500)}`);
  };
  return {
    /** Execute SQL; returns the wrangler result. */
    sql(query) {
      return run(['--command', query]);
    },
    /** Execute SQL and return the rows of the last statement. */
    rows(query) {
      const out = run(['--json', '--command', query], { json: true });
      return JSON.parse(String(out))[0]?.results ?? [];
    },
  };
}

/** The variables the Worker must be given for a hermetic run. */
export function workerVars(fake, overrides = {}) {
  const base = fake?.url;
  return {
    DEV_RETURN_LINK: '1',
    RUNNER_TOKEN: 'e2e-runner-token',
    DISABLE_LEGACY_RUNNER_TOKEN: '',
    ASSISTANT_EMAILS: '',
    SESSION_SECRET: 'e2e-session-secret',
    SITE_URL: 'http://localhost:4321',
    PORTAL_URL: 'http://localhost:4321',
    OAUTH_CALLBACK_BASE: 'http://localhost:4321',
    GITHUB_WEBHOOK_SECRET: 'test-webhook-secret',
    GITHUB_APP_ID: fake?.state.github.appId ?? '12345',
    GITHUB_APP_PRIVATE_KEY: testAppKey(),
    MARKETING_TOKEN: 'e2e-marketing-token',
    ...(base
      ? {
          CLOUDFLARE_OAUTH_CLIENT_ID: fake.state.cloudflare.oauth.id,
          CLOUDFLARE_OAUTH_CLIENT_SECRET: fake.state.cloudflare.oauth.secret,
          CLOUDFLARE_OAUTH_BASE: base,
          CLOUDFLARE_API_BASE: `${base}/client/v4`,
          CF_API_BASE: `${base}/client/v4`,
          GH_API_BASE: `${base}/github`,
          GITHUB_API_BASE: `${base}/github`,
          DEEPSEEK_API_KEY: DEEPSEEK_KEY,
          DEEPSEEK_API_BASE: `${base}/deepseek`,
        }
      : {}),
    ...overrides,
  };
}

let appKey = null;
/** One test RSA key per process: `appJwt` needs a real PKCS#8 key to sign. */
function testAppKey() {
  if (!appKey) {
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    appKey = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  }
  return appKey;
}

/**
 * Start the real Worker on a free port, pointed at a throwaway state folder.
 * Resolves once `/health` answers. Pass `baseUrl` to use an already-running
 * server instead (the Playwright journeys start one for the browser).
 */
export async function startWorker({ stateDir, fake, vars = {}, baseUrl, env = {}, startupTimeoutMs = 60_000 } = {}) {
  if (!stateDir) throw new Error('startWorker needs a stateDir (the D1 persistence folder).');
  if (baseUrl) {
    return { url: baseUrl, port: Number(new URL(baseUrl).port || 80), logs: () => '', stop: async () => {}, external: true };
  }
  const port = await freePort();
  const url = `http://localhost:${port}`;
  const dev = spawn('npx', ['vite', 'dev', '--port', String(port), '--strictPort'], {
    cwd: WORKER_DIR,
    env: {
      ...process.env,
      // The local email store is what `mailOutbox()` reads.
      X_LOCAL_EXPLORER: 'true',
      MALIPETEK_E2E_STATE: stateDir,
      MALIPETEK_E2E_VARS: JSON.stringify(workerVars(fake, vars)),
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true,
  });
  let log = '';
  dev.stdout.on('data', (chunk) => (log += chunk));
  dev.stderr.on('data', (chunk) => (log += chunk));

  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    const kill = (signal) => {
      try {
        process.kill(-dev.pid, signal); // the whole group: npx, vite, workerd
      } catch {}
    };
    kill('SIGTERM');
    for (let i = 0; i < 30 && dev.exitCode === null && dev.signalCode === null; i += 1) await sleep(100);
    kill('SIGKILL');
  };

  let up = false;
  for (let i = 0; i < Math.ceil(startupTimeoutMs / 1000) && !up; i += 1) {
    up = await fetch(`${url}/health`)
      .then((r) => r.ok)
      .catch(() => false);
    if (!up) await sleep(1000);
  }
  if (!up) {
    await stop();
    throw new Error(`the dev server did not start:\n${log.slice(-3000)}`);
  }
  return { url, port, logs: () => log, stop, external: false };
}

/** Requests against the running Worker, retrying the D1 lock bounce. */
export function makeCall(workerUrl) {
  const call = async (path, { method = 'GET', body, auth, headers = {} } = {}, tries = 3) => {
    try {
      const res = await fetch(workerUrl + path, {
        method,
        headers: { 'content-type': 'application/json', ...(auth ? { authorization: `Bearer ${auth}` } : {}), ...headers },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      return { status: res.status, data: await res.json().catch(() => null), headers: res.headers };
    } catch (error) {
      // `wrangler d1 execute` writing the same SQLite file can bounce workerd
      // for a moment; the request itself never reached the Worker.
      if (tries > 1 && /fetch failed/i.test(String(error))) {
        await sleep(400);
        return call(path, { method, body, auth, headers }, tries - 1);
      }
      throw error;
    }
  };
  return call;
}

/** A real magic-link sign-in through the dev-only returned link. */
export async function signInWith(call, email) {
  const asked = await call('/auth/request', { method: 'POST', body: { email, turnstileToken: DUMMY_TURNSTILE } });
  if (!asked.data?.devLink) throw new Error(`sign-in for ${email} returned no dev link: ${JSON.stringify(asked)}`);
  const token = new URL(asked.data.devLink).hash.match(/token=([^&]+)/)[1];
  const verified = await call('/auth/verify', { method: 'POST', body: { token } });
  return { session: verified.data.session, user: verified.data.user };
}

/**
 * A client account with a live session, written straight into the test D1.
 * Real sign-ins are rate-limited per IP, so tests spend them only where the
 * sign-in itself is under test.
 */
export function makeAccount(sql, email, { verified = true, role = 'client' } = {}) {
  const id = randomUUID();
  const token = randomBytes(24).toString('hex');
  const hash = createHash('sha256').update(token).digest('hex');
  const nowSeconds = Math.floor(Date.now() / 1000);
  sql(
    `INSERT INTO users (id, email, role, created_at, verified_at) VALUES ('${id}', '${email}', '${role}', ${nowSeconds}, ${verified ? nowSeconds : 'NULL'});
     INSERT INTO sessions (token_hash, user_id, expires_at, created_at) VALUES ('${hash}', '${id}', ${nowSeconds + 86400}, ${nowSeconds});`,
  );
  return { session: token, user: { id, email, role } };
}

/** What `send_email` bindings wrote during this session, from the local email store. */
export async function mailOutbox(workerUrl, filter = {}) {
  const endpoint = `${workerUrl}/cdn-cgi/local/explorer/api/local/email/sending`;
  const listResponse = await fetch(`${endpoint}?per_page=100`).catch(() => null);
  if (!listResponse?.ok) {
    throw new Error(
      `the local email outbox is not available (${listResponse?.status ?? 'no response'}). Start the Worker through startHarness/startWorker, which sets X_LOCAL_EXPLORER=true.`,
    );
  }
  const list = await listResponse.json();
  const items = Array.isArray(list.result) ? list.result : [];
  const messages = [];
  for (const item of items) {
    const detailResponse = await fetch(`${endpoint}?email_id=${encodeURIComponent(item.messageId)}`);
    const detail = detailResponse.ok ? await detailResponse.json() : null;
    const message = detail?.result ?? item;
    messages.push({
      id: item.messageId,
      from: message.from ?? item.from,
      to: message.to ?? item.to ?? [],
      subject: message.subject ?? item.subject,
      text: message.text ?? '',
      html: message.html ?? '',
      sentAt: message.sentAt ?? item.sentAt ?? null,
      headers: message.headers ?? item.headers ?? {},
    });
  }
  const wanted = (value, pattern) => (pattern === undefined ? true : Array.isArray(pattern) ? pattern.includes(value) : value === pattern);
  return messages.filter((m) => {
    if (filter.to !== undefined) {
      const recipients = Array.isArray(m.to) ? m.to : [m.to];
      const wantedTo = Array.isArray(filter.to) ? filter.to : [filter.to];
      if (!wantedTo.every((t) => recipients.some((r) => String(r).toLowerCase().includes(String(t).toLowerCase())))) return false;
    }
    if (!wanted(m.subject, filter.subject)) return false;
    if (filter.subjectIncludes && !String(m.subject).includes(filter.subjectIncludes)) return false;
    if (filter.textIncludes && !String(m.text).includes(filter.textIncludes)) return false;
    return true;
  });
}

/* —————————————————————— one-call harness —————————————————————— */

/**
 * A complete hermetic world: fake providers, a migrated throwaway database,
 * and the real Worker. Everything is torn down by `stop()`.
 *
 * @param {object} [options]
 * @param {object} [options.fake]       an existing fake from `startFakeHttpServer`
 * @param {string} [options.stateDir]   reuse a state folder (`keepState` then keeps it)
 * @param {string} [options.baseUrl]    use an already-running Worker
 * @param {object} [options.vars]       extra vars, merged over the harness defaults
 * @param {boolean} [options.kb]        also create the KB_D1 tables
 * @param {boolean} [options.keepState] do not delete the state folder on stop
 * @param {boolean} [options.managedFake] close the fake on stop (default true when created here)
 */
export async function startHarness({
  fake = null,
  stateDir = null,
  baseUrl = null,
  vars = {},
  kb = false,
  keepState = false,
  managedFake = null,
} = {}) {
  if (baseUrl && !stateDir) throw new Error('startHarness with baseUrl needs the stateDir that server uses, so SQL seeding reaches the same D1.');
  const ownsFake = !fake;
  const fakeServer = fake ?? (await startFakeHttpServer());
  const ownsState = !stateDir;
  const dir = stateDir ?? mkdtempSync(join(tmpdir(), 'ptech-e2e-state-'));
  const closeFake = managedFake ?? ownsFake;

  let worker;
  try {
    migrateDatabase(dir, { kb });
    worker = await startWorker({ stateDir: dir, fake: fakeServer, vars, baseUrl });
  } catch (error) {
    if (closeFake) await fakeServer.close();
    if (ownsState) rmSync(dir, { recursive: true, force: true });
    throw error;
  }
  const { sql, rows } = sqlTools(dir);
  const call = makeCall(worker.url);

  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    await worker.stop();
    if (closeFake) await fakeServer.close();
    if (ownsState && !keepState) rmSync(dir, { recursive: true, force: true });
  };

  return {
    url: worker.url,
    stateDir: dir,
    fake: fakeServer,
    call,
    sql,
    rows,
    /** `{ session, user }` seeded straight into D1. */
    account: (email, options) => makeAccount(sql, email, options),
    signIn: (email) => signInWith(call, email),
    /** Mail written through the `send_email` bindings, newest last. */
    mailOutbox: (filter) => mailOutbox(worker.url, filter),
    logs: worker.logs,
    stop,
  };
}

/** The value `.dev.vars` gives a key (a real `.dev.vars` wins over injected vars). */
export function devVar(name) {
  const file = join(WORKER_DIR, '.dev.vars');
  if (!existsSync(file)) return undefined;
  const line = readFileSync(file, 'utf8')
    .split('\n')
    .find((l) => l.startsWith(`${name}=`));
  return line === undefined ? undefined : line.slice(name.length + 1).trim();
}
