import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cloudflareApiBase, deployTargetEnv, describeTarget, detectProviderBuild, listDomains, listPages, listWorkerBuilds, listWorkers, normalizeRepo, parseDeployTarget, pickConnection, readDeployTarget, repointTarget } from '../src/hosting.ts';
import { GH_API, githubApiBase } from '../src/ghapp.ts';
import type { Env } from '../src/shared.ts';

const answer = (status: number, body: unknown) => (async () => new Response(JSON.stringify(body), { status })) as typeof fetch;

test('hosting: Pages projects come back with their production branch and domains', async () => {
  const seen: string[] = [];
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    seen.push(`${url} ${(init?.headers as Record<string, string>).authorization}`);
    return new Response(JSON.stringify({ success: true, result: [{ name: 'petekkoleji', subdomain: 'petekkoleji.pages.dev', production_branch: 'main', domains: ['petekkoleji.com'] }] }), { status: 200 });
  }) as typeof fetch;
  const pages = await listPages('acc1', 'tok', fetchImpl);
  assert.deepEqual(pages, { ok: true, items: [{ name: 'petekkoleji', subdomain: 'petekkoleji.pages.dev', productionBranch: 'main', domains: ['petekkoleji.com'], source: { type: null, repo: null, productionBranch: null, previews: false } }] });
  assert.equal(seen[0], 'https://api.cloudflare.com/client/v4/accounts/acc1/pages/projects Bearer tok');
});

test('hosting: a Pages project says when the provider builds it from Git', async () => {
  const pages = await listPages('acc1', 'tok', answer(200, { success: true, result: [
    // Git-connected (the Pages Git integration): source.config carries the repo.
    { name: 'petekkoleji', production_branch: 'main', domains: [],
      source: { type: 'github', config: { owner: 'PetekKoleji', repo_name: 'petekkoleji.com', production_branch: 'main', preview_deployment_setting: 'all' } } },
    // Direct upload: no source at all.
    { name: 'uploads', production_branch: 'main', domains: [] },
    // Connected to GitLab, previews off.
    { name: 'noprev', production_branch: 'trunk', domains: [],
      source: { type: 'gitlab', config: { owner: 'grp', repo_name: 'site', production_branch: 'trunk', preview_deployment_setting: 'none' } } },
    // Previews only for named branches.
    { name: 'gated', production_branch: 'main', domains: [],
      source: { type: 'github', config: { owner: 'o', repo_name: 'r', production_branch: 'main', preview_deployment_setting: 'preview_branches', preview_branch_includes: ['dev'] } } },
    { name: 'gated-empty', production_branch: 'main', domains: [],
      source: { type: 'github', config: { owner: 'o', repo_name: 'r2', production_branch: 'main', preview_deployment_setting: 'preview_branches', preview_branch_includes: [] } } },
    // A source shape the parser does not know reads as not git-connected.
    { name: 'odd', production_branch: 'main', domains: [], source: { type: 'bitbucket' } },
  ] }));
  assert.ok(pages.ok);
  assert.deepEqual(pages.items.map((p) => [p.name, p.source]), [
    ['petekkoleji', { type: 'github', repo: 'PetekKoleji/petekkoleji.com', productionBranch: 'main', previews: true }],
    ['uploads', { type: null, repo: null, productionBranch: null, previews: false }],
    ['noprev', { type: 'gitlab', repo: 'grp/site', productionBranch: 'trunk', previews: false }],
    ['gated', { type: 'github', repo: 'o/r', productionBranch: 'main', previews: true }],
    ['gated-empty', { type: 'github', repo: 'o/r2', productionBranch: 'main', previews: false }],
    ['odd', { type: null, repo: null, productionBranch: null, previews: false }],
  ]);
});

test('hosting: a stored repo URL normalizes to owner/name, GitHub only', () => {
  assert.equal(normalizeRepo('https://github.com/PetekKoleji/petekkoleji.com'), 'petekkoleji/petekkoleji.com');
  assert.equal(normalizeRepo('https://github.com/petekkoleji/petekkoleji.com.git'), 'petekkoleji/petekkoleji.com');
  assert.equal(normalizeRepo('https://github.com/petekkoleji/petekkoleji.com/'), 'petekkoleji/petekkoleji.com');
  assert.equal(normalizeRepo('git@github.com:PetekKoleji/petekkoleji.com.git'), 'petekkoleji/petekkoleji.com');
  assert.equal(normalizeRepo('https://gitlab.com/a/b'), null);
  assert.equal(normalizeRepo('https://github.com/malipetek.github.io'), null);
  assert.equal(normalizeRepo('not a url'), null);
  assert.equal(normalizeRepo(null), null);
});

test('hosting: detected is the one Pages project the provider builds from the project repo', () => {
  const connected = (name: string, repo: string) => ({
    name, subdomain: `${name}.pages.dev`, productionBranch: 'main', domains: [],
    source: { type: 'github' as const, repo, productionBranch: 'main', previews: true },
  });
  const upload = { name: 'uploads', subdomain: 'uploads.pages.dev', productionBranch: 'main', domains: [], source: { type: null, repo: null, productionBranch: null, previews: false } };
  assert.deepEqual(
    detectProviderBuild([connected('petekkoleji', 'petekkoleji/petekkoleji.com'), upload], 'petekkoleji/petekkoleji.com'),
    { provider: 'cloudflare', kind: 'pages', name: 'petekkoleji', productionBranch: 'main', builds: 'provider', repo: 'petekkoleji/petekkoleji.com' },
  );
  // The compare is case-insensitive, as GitHub names are.
  assert.equal(detectProviderBuild([connected('p', 'PETEKKOLEJI/Petekkoleji.com')], 'petekkoleji/petekkoleji.com')?.name, 'p');
  // No repo, no match, or two matches: nothing unambiguous to say.
  assert.equal(detectProviderBuild([connected('p', 'a/b')], null), null);
  assert.equal(detectProviderBuild([connected('p', 'a/b'), upload], 'c/d'), null);
  assert.equal(detectProviderBuild([connected('p', 'a/b'), connected('q', 'a/b')], 'a/b'), null);
  assert.equal(detectProviderBuild([], 'a/b'), null);
});

test('hosting: a Pages site built from another repo is named with repoDiffers only for this project’s domain or target', () => {
  const pages = (name: string, repo: string | null, domains: string[] = []) => ({
    name, subdomain: `${name}.pages.dev`, productionBranch: 'main', domains: [`${name}.pages.dev`, ...domains],
    source: { type: repo ? 'github' as const : null, repo, productionBranch: repo ? 'main' : null, previews: Boolean(repo) },
  });
  // The project records an empty onboarding stub; the school's site is built from its own repo.
  const live = pages('petekkoleji', 'petekkoleji/petekkoleji.com', ['petekkoleji.com']);
  const diff = {
    provider: 'cloudflare', kind: 'pages', name: 'petekkoleji', productionBranch: 'main', builds: 'provider',
    repo: 'petekkoleji/petekkoleji.com', repoDiffers: true,
  };
  // Another site's custom domain, or the only built project in the account, is not evidence.
  assert.equal(detectProviderBuild([live], 'malipetek/petekkoleji'), null);
  assert.equal(detectProviderBuild([live], null), null);
  assert.equal(detectProviderBuild([live], 'malipetek/petekkoleji', { projectDomains: ['ozeltur.com.tr'] }), null);
  // This project's own site domain, or the recorded deploy target, is the live site.
  assert.deepEqual(detectProviderBuild([live], 'malipetek/petekkoleji', { projectDomains: ['petekkoleji.com'] }), diff);
  assert.equal(detectProviderBuild([live], null, { projectDomains: ['PETEKKOLEJI.COM.'] })?.repoDiffers, true);
  const bare = pages('site', 'o/site');
  assert.deepEqual(detectProviderBuild([bare], 'x/y', { target: { provider: 'cloudflare', kind: 'pages', name: 'site', productionBranch: 'main' } }), {
    provider: 'cloudflare', kind: 'pages', name: 'site', productionBranch: 'main', builds: 'provider',
    repo: 'o/site', repoDiffers: true,
  });
  // No evidence, two live sites, or a direct upload: nothing to say.
  assert.equal(detectProviderBuild([bare], 'x/y'), null);
  assert.equal(detectProviderBuild([live, pages('other', 'o/other', ['other.com'])], 'x/y', { projectDomains: ['petekkoleji.com', 'other.com'] }), null);
  assert.equal(detectProviderBuild([pages('upload', null, ['petekkoleji.com'])], 'x/y', { projectDomains: ['petekkoleji.com'] }), null);
  // An exact repo match anywhere in the account still wins.
  assert.equal(detectProviderBuild([live, pages('mine', 'x/y')], 'x/y', { projectDomains: ['petekkoleji.com'] })?.name, 'mine');
});

test('hosting: a refused call names the permission the token lacks, and never echoes the token', async () => {
  const pages = await listPages('acc1', 'secret-token', answer(403, { success: false, errors: [{ code: 10000, message: 'Authentication error' }] }));
  assert.equal(pages.ok, false);
  assert.match(JSON.stringify(pages), /Cloudflare Pages: Read/);
  assert.doesNotMatch(JSON.stringify(pages), /secret-token/);
});

test('hosting: Worker scripts come back newest first', async () => {
  const workers = await listWorkers('acc1', 'tok', answer(200, { success: true, result: [
    { id: 'old', modified_on: '2025-01-02T00:00:00Z' },
    { id: 'new', modified_on: '2026-11-20T00:00:00Z' },
  ] }));
  assert.deepEqual(workers.ok && workers.items.map((w) => w.name), ['new', 'old']);
});

test('hosting: Workers Builds names the repo a Worker is built from, by its tag', async () => {
  const seen: string[] = [];
  const fetchImpl = (async (url: string) => {
    seen.push(String(url));
    if (String(url).endsWith('/builds/workers/tag-site')) {
      return new Response(JSON.stringify({ success: true, result: {
        script_tag: 'tag-site',
        git_repository: { repo_name: 'petekkoleji.com', provider_type: 'github', provider_account_name: 'petekkoleji', branch: 'main' },
        previews_enabled: true,
      } }), { status: 200 });
    }
    return new Response(JSON.stringify({ success: false, errors: [{ code: 8000000 }] }), { status: 404 });
  }) as typeof fetch;
  const builds = await listWorkerBuilds('acc1', 'tok', [
    { name: 'site', tag: 'tag-site', modifiedOn: null },
    { name: 'mailer', tag: 'tag-mail', modifiedOn: null },
    { name: 'untagged', tag: null, modifiedOn: null },
  ], fetchImpl);
  assert.deepEqual(builds, { ok: true, items: [{ name: 'site', repo: 'petekkoleji/petekkoleji.com', productionBranch: 'main', previews: true }] });
  // A Worker without a tag cannot be asked about.
  assert.equal(seen.length, 2);
  const refused = await listWorkerBuilds('acc1', 'secret-token', [{ name: 'site', tag: 't', modifiedOn: null }],
    answer(403, { success: false, errors: [{ code: 10000 }] }));
  assert.equal(refused.ok, false);
  assert.match(JSON.stringify(refused), /Workers Builds Configuration: Read/);
  assert.doesNotMatch(JSON.stringify(refused), /secret-token/);
});

test('hosting: a Worker built by Workers Builds is detected from its repo or the deploy target', () => {
  const worker = { name: 'petekkoleji', repo: 'PetekKoleji/petekkoleji.com', productionBranch: 'main', previews: true };
  // Same repo as the project records: named without repoDiffers.
  assert.deepEqual(detectProviderBuild([], 'petekkoleji/petekkoleji.com', { workers: [worker] }), {
    provider: 'cloudflare', kind: 'workers', name: 'petekkoleji', productionBranch: 'main', builds: 'provider', repo: 'petekkoleji/petekkoleji.com',
  });
  // The recorded deploy target is the live site, repoDiffers.
  assert.deepEqual(detectProviderBuild(null, 'malipetek/petekkoleji', { workers: [worker], target: { provider: 'cloudflare', kind: 'workers', name: 'petekkoleji', productionBranch: 'main' } }), {
    provider: 'cloudflare', kind: 'workers', name: 'petekkoleji', productionBranch: 'main', builds: 'provider', repo: 'petekkoleji/petekkoleji.com', repoDiffers: true,
  });
  // Served by nothing and not the target: nothing to say.
  assert.equal(detectProviderBuild(null, 'malipetek/petekkoleji', { workers: [worker] }), null);
});

test('hosting: a deploy target is a Pages project or a Worker, with a production branch', () => {
  assert.deepEqual(parseDeployTarget({ kind: 'pages', name: 'petekkoleji' }), { provider: 'cloudflare', kind: 'pages', name: 'petekkoleji', productionBranch: 'main', builds: 'fleet' });
  assert.equal(parseDeployTarget(null), null);
  assert.deepEqual(parseDeployTarget({ kind: 'r2', name: 'x' }), { error: 'bad_kind' });
  assert.deepEqual(parseDeployTarget({ kind: 'pages', name: 'Bad Name' }), { error: 'bad_name' });
  assert.deepEqual(parseDeployTarget(undefined), { error: 'bad_target' });
  assert.equal(readDeployTarget('not json'), null);
  assert.deepEqual(deployTargetEnv(readDeployTarget('{"kind":"workers","name":"site","productionBranch":"prod"}')), {
    PTECH_DEPLOY_PROVIDER: 'cloudflare', PTECH_DEPLOY_KIND: 'workers', PTECH_DEPLOY_NAME: 'site', PTECH_DEPLOY_PRODUCTION_BRANCH: 'prod', PTECH_DEPLOY_BUILDS: 'fleet',
  });
  assert.deepEqual(deployTargetEnv(null), {});
});

test('hosting: a deploy target may record who builds — provider or fleet — defaulting to the fleet', () => {
  assert.equal((parseDeployTarget({ kind: 'pages', name: 'x', builds: 'provider' }) as any)?.builds, 'provider');
  assert.equal((parseDeployTarget({ kind: 'pages', name: 'x', builds: 'fleet' }) as any)?.builds, 'fleet');
  assert.deepEqual(parseDeployTarget({ kind: 'pages', name: 'x', builds: 'nobody' }), { error: 'bad_builds' });
  assert.deepEqual(parseDeployTarget({ kind: 'pages', name: 'x', builds: 1 }), { error: 'bad_builds' });
  // Rows stored before `builds` existed read as fleet.
  assert.equal(readDeployTarget('{"kind":"pages","name":"x"}')?.builds, 'fleet');
  assert.equal(deployTargetEnv(readDeployTarget('{"kind":"pages","name":"x","builds":"provider"}')).PTECH_DEPLOY_BUILDS, 'provider');
});

test('hosting: a target can name the client OAuth grant and the account in it', () => {
  const account = '3b10da484bffbc2d9ef9f1d244cfa2f9';
  assert.deepEqual(parseDeployTarget({ kind: 'workers', name: 'petekkoleji', connectionId: 8, accountId: account }), {
    provider: 'cloudflare', kind: 'workers', name: 'petekkoleji', productionBranch: 'main', builds: 'fleet', connectionId: 8, accountId: account,
  });
  assert.deepEqual(parseDeployTarget({ kind: 'workers', name: 'x', connectionId: 8, accountId: 'nope' }), { error: 'bad_account' });
  assert.deepEqual(parseDeployTarget({ kind: 'workers', name: 'x', connectionId: -1, accountId: account }), { error: 'bad_connection' });
});

test('hosting: the grant is the asked one, then the target, then the owner’s newest — and only the owner’s', () => {
  const school = { id: 8, email: 'petekkoleji2023@gmail.com', accounts: [{ id: 'a', name: "Petekkoleji2023@gmail.com's Account" }] };
  const other = { id: 1, email: 'altermalipetek@gmail.com', accounts: [{ id: 'b', name: 'x' }] };
  // The caller passes only the owner's live grants, so that is all this can
  // pick: a school-shaped email no longer reaches past the newest grant.
  assert.equal(pickConnection([other, school], { requested: 8 })?.id, 8);
  assert.equal(pickConnection([other, school], { target: { provider: 'cloudflare', kind: 'workers', name: 'x', productionBranch: 'main', connectionId: 1, accountId: 'b' } })?.id, 1);
  assert.equal(pickConnection([other, school], {})?.id, 1);
  // An id that is not one of the owner's grants (another user's, a revoked
  // one) is never picked: the owner's newest stands in.
  assert.equal(pickConnection([school], { requested: 1 })?.id, 8);
  assert.equal(pickConnection([], { requested: 1 }), null);
});

test('hosting: the domains say what serves them, a pages.dev CNAME naming the Pages project', async () => {
  const fetchImpl = (async (url: string) => {
    const body = (result: unknown) => new Response(JSON.stringify({ success: true, result }), { status: 200 });
    if (url.includes('/zones?account.id=')) return body([{ id: 'z1', name: 'petekkoleji.com' }]);
    if (url.endsWith('/workers/domains')) return body([]);
    if (url.includes('/workers/routes')) return body([{ pattern: 'petekkoleji.com/api/mail*', script: 'petekkoleji-mailer' }]);
    if (url.includes('/dns_records')) return body([
      { type: 'CNAME', name: 'petekkoleji.com', content: 'petekkoleji-site.pages.dev', proxied: true },
      { type: 'CNAME', name: 'cms.petekkoleji.com', content: 'directus.example.net', proxied: true },
      { type: 'MX', name: 'petekkoleji.com', content: 'mx.example.net' },
    ]);
    return new Response('{}', { status: 404 });
  }) as typeof fetch;
  const domains = await listDomains('acc', 'tok', fetchImpl);
  assert.ok(domains.ok);
  assert.deepEqual(domains.ok && domains.items.map((d) => `${d.host} ${d.kind} ${d.name}`), [
    'petekkoleji.com/api/mail* workers petekkoleji-mailer',
    'petekkoleji.com pages petekkoleji-site',
    'cms.petekkoleji.com dns directus.example.net',
  ]);
});

test('hosting: CLOUDFLARE_API_BASE / CF_API_BASE point every Cloudflare call at a fake', async () => {
  const seen: string[] = [];
  const fetchImpl = (async (url: string) => {
    seen.push(String(url));
    const body = (result: unknown) => new Response(JSON.stringify({ success: true, result }), { status: 200 });
    if (String(url).endsWith('/pages/projects')) return body([]);
    if (String(url).endsWith('/workers/scripts')) return body([]);
    if (String(url).includes('/zones?account.id=')) return body([]);
    if (String(url).endsWith('/workers/domains')) return body([]);
    return new Response('{}', { status: 404 });
  }) as typeof fetch;
  const viaLong = { CLOUDFLARE_API_BASE: 'http://cf.test/client/v4/' } as unknown as Env;
  await listPages('acc1', 'tok', fetchImpl, { env: viaLong });
  await listWorkers('acc1', 'tok', fetchImpl, { env: viaLong });
  await listDomains('acc1', 'tok', fetchImpl, { env: viaLong });
  assert.ok(seen.length >= 4);
  assert.ok(seen.every((url) => url.startsWith('http://cf.test/client/v4/')), seen.join('\n'));
  assert.equal(seen[0], 'http://cf.test/client/v4/accounts/acc1/pages/projects');

  // The shorter name wins when both are set, and an explicit apiBase wins over both.
  seen.length = 0;
  const both = { CF_API_BASE: 'http://cf-new.test/client/v4', CLOUDFLARE_API_BASE: 'http://cf-old.test/client/v4' } as unknown as Env;
  await listPages('acc1', 'tok', fetchImpl, { env: both });
  assert.equal(seen[0], 'http://cf-new.test/client/v4/accounts/acc1/pages/projects');
  seen.length = 0;
  await listPages('acc1', 'tok', fetchImpl, { env: both, apiBase: 'http://explicit.test/v4/' });
  assert.equal(seen[0], 'http://explicit.test/v4/accounts/acc1/pages/projects');
});

test('hosting: cloudflareApiBase defaults to the real API and trims trailing slashes', () => {
  assert.equal(cloudflareApiBase(), 'https://api.cloudflare.com/client/v4');
  assert.equal(cloudflareApiBase({} as Env), 'https://api.cloudflare.com/client/v4');
  assert.equal(cloudflareApiBase({ CF_API_BASE: 'http://a.test/v4//' } as Env), 'http://a.test/v4');
  assert.equal(cloudflareApiBase({ CLOUDFLARE_API_BASE: 'http://b.test/v4/' } as Env), 'http://b.test/v4');
});

test('hosting: the GitHub API base follows GH_API_BASE / GITHUB_API_BASE like the Cloudflare one', () => {
  assert.equal(githubApiBase({} as Env), GH_API);
  assert.equal(githubApiBase({ GITHUB_API_BASE: 'http://gh.test/api' } as Env), 'http://gh.test/api');
  assert.equal(githubApiBase({ GH_API_BASE: 'http://gh.test/api/' } as Env), 'http://gh.test/api');
  // The shorter name wins when both are set.
  assert.equal(githubApiBase({ GH_API_BASE: 'http://a.test', GITHUB_API_BASE: 'http://b.test' } as Env), 'http://a.test');
});

test('hosting: reconnecting moves a target off the grant it replaced, never off a live one', () => {
  const target = { provider: 'cloudflare' as const, kind: 'pages' as const, name: 'site', productionBranch: 'main', builds: 'provider' as const, connectionId: 9, accountId: 'acc' };
  assert.deepEqual(repointTarget(target, [12], 12, [{ id: 'acc' }]), { ...target, connectionId: 12 });
  // The old grant is still live: leave it.
  assert.equal(repointTarget(target, [9, 12], 12, [{ id: 'acc' }]), null);
  // The new grant does not reach the target's account.
  assert.equal(repointTarget(target, [12], 12, [{ id: 'other' }]), null);
  // A token-based target, or one already on the new grant.
  assert.equal(repointTarget({ ...target, connectionId: undefined }, [12], 12, [{ id: 'acc' }]), null);
  assert.equal(repointTarget({ ...target, connectionId: 12 }, [12], 12, [{ id: 'acc' }]), null);
});

test('hosting: an app-store or Google Play target names the app, who builds it and whose account', () => {
  assert.deepEqual(parseDeployTarget({ provider: 'app-store', name: 'malipetek.rentalmanagement', builds: 'provider', account: 'malipetek@gmail.com' }), {
    provider: 'app-store', kind: 'ios-app', name: 'malipetek.rentalmanagement', productionBranch: 'main', builds: 'provider', account: 'malipetek@gmail.com',
  });
  assert.deepEqual(parseDeployTarget({ provider: 'google-play', name: 'online.malipetek.rentalmanagement' }), {
    provider: 'google-play', kind: 'android-app', name: 'online.malipetek.rentalmanagement', productionBranch: 'main', builds: 'manual',
  });
  // Google Play has no store-side CI; ids must look like ids; kinds must match the store.
  assert.deepEqual(parseDeployTarget({ provider: 'google-play', name: 'a.b', builds: 'provider' }), { error: 'bad_builds' });
  assert.deepEqual(parseDeployTarget({ provider: 'app-store', name: 'nodots' }), { error: 'bad_name' });
  assert.deepEqual(parseDeployTarget({ provider: 'app-store', name: 'a.b', kind: 'android-app' }), { error: 'bad_kind' });
  const env = deployTargetEnv(readDeployTarget(JSON.stringify({ provider: 'app-store', name: 'malipetek.rentalmanagement', builds: 'provider' })));
  assert.equal(env.PTECH_DEPLOY_PROVIDER, 'app-store');
  assert.equal(env.PTECH_DEPLOY_APP_ID, 'malipetek.rentalmanagement');
  assert.equal(env.PTECH_DEPLOY_BUILDS, 'provider');
  assert.equal(describeTarget({ provider: 'app-store', kind: 'ios-app', name: 'a.b', builds: 'provider' }), 'App Store app a.b, built by Xcode Cloud');
  assert.equal(describeTarget({ provider: 'google-play', kind: 'android-app', name: 'a.b', builds: 'manual', account: 'x@y' }), 'Google Play app a.b, uploaded by hand (x@y)');
});
