/*
 * Where a project's work goes live on the client's own Cloudflare account.
 *
 * The client connects Cloudflare on their project (an account id and a scoped
 * API token, sealed in project_secrets). This module uses that credential on
 * the admin's behalf to answer one question — what is deployed in that account
 * — and parses the deploy target the admin picks from the answer. The token
 * never leaves the Worker; a call the token is not allowed to make comes back
 * as a named missing permission, not as an empty list.
 */
import type { Env } from './shared.ts';

/**
 * `connectionId` and `accountId` name the project owner's Cloudflare OAuth
 * grant (cloudflare_connections) and the account in it the target lives in;
 * without them the target deploys with a token stored on the project.
 */
export type CloudflareTarget = {
  provider: 'cloudflare';
  kind: 'pages' | 'workers';
  name: string;
  productionBranch: string;
  /**
   * Who builds a pushed branch into a deployment: 'provider' when the host
   * itself builds the connected Git repo (Cloudflare Pages Git integration,
   * Workers Builds — push a branch for a preview, merge to publish), 'fleet'
   * when our runners deploy with the client's credential. Old rows have no
   * `builds`; they read as 'fleet'.
   */
  builds?: 'provider' | 'fleet';
  connectionId?: number;
  accountId?: string;
};

/**
 * A client's own EveryApp Gateway (one `every-app-gateway` Worker + D1 + R2 in
 * *their* Cloudflare account) and the project's default app on it. Reaching
 * the account always goes through the project owner's Cloudflare grant
 * (`connectionId`, rule 2), so both are required. `kind` says what the
 * project delivers: the Gateway itself or an app behind it. `adopted` marks a
 * Gateway that existed before PTech: recording it was a read, nothing more
 * (rule 4). PTech holds no EveryApp value here or anywhere else.
 */
export type EveryAppTarget = {
  provider: 'everyapp';
  kind: 'gateway' | 'app';
  /** The Worker name a run deploys: `every-app-gateway` or the app id. */
  name: string;
  /** `apps.client.com`: no scheme, no trailing dot, never a zone apex. */
  gatewayDomain: string;
  /** The project's default app; other apps on the Gateway are artifacts. EveryApp ids are permanent. */
  appId: string;
  /** Only this branch goes live (rule 4). */
  productionBranch: string;
  /** 32 hex: the client's Cloudflare account. */
  accountId: string;
  /** The project owner's `cloudflare_connections` row. */
  connectionId: number;
  /** Cloudflare Access in front of the Gateway: recorded; 'off' is a decision, never a default. */
  access: 'on' | 'off';
  /** The Gateway existed before PTech and was recorded by a read (rule 4). */
  adopted: boolean;
  /** EveryApp deploys only through `everyapp deploy` on a fleet node. */
  builds: 'fleet';
};

/**
 * An app released through a store: the App Store (an iOS app, named by its
 * bundle id) or Google Play (an Android app, named by its package name).
 * `builds` says who turns a branch into a store build: 'provider' when the
 * store's own CI builds the connected repo (Xcode Cloud), 'fleet' when our
 * runners build and upload it with the project's store key, 'manual' when a
 * person uploads builds by hand. Store credentials are API keys kept with the
 * project's secrets; neither store offers OAuth for this.
 */
export type StoreTarget = {
  provider: 'app-store' | 'google-play';
  kind: 'ios-app' | 'android-app';
  name: string;
  productionBranch: string;
  builds: 'provider' | 'fleet' | 'manual';
  /** Whose store account it ships under, as people know it (an email or team name). */
  account?: string;
  /** Store targets never borrow a Cloudflare grant. */
  connectionId?: undefined;
  accountId?: undefined;
};

export type DeployTarget = CloudflareTarget | EveryAppTarget | StoreTarget;

/** Where a target goes live, in the words people use: one wording for every surface. */
export function describeTarget(target: {
  provider: string; kind: string; name: string; gatewayDomain?: string; builds?: string; account?: string;
}): string {
  switch (target.provider) {
    case 'everyapp':
      return `EveryApp ${target.kind === 'gateway' ? 'gateway' : `app ${target.name}`} on ${target.gatewayDomain ?? 'your gateway'}`;
    case 'app-store':
      return `App Store app ${target.name}${target.builds === 'provider' ? ', built by Xcode Cloud' : target.builds === 'manual' ? ', uploaded by hand' : ''}${target.account ? ` (${target.account})` : ''}`;
    case 'google-play':
      return `Google Play app ${target.name}${target.builds === 'manual' ? ', uploaded by hand' : ''}${target.account ? ` (${target.account})` : ''}`;
    default:
      return target.kind === 'pages' ? `Cloudflare Pages (${target.name})` : `Cloudflare Workers (${target.name})`;
  }
}

const STORE_KIND = { 'app-store': 'ios-app', 'google-play': 'android-app' } as const;
/** A bundle id or package name: `com.example.app`, `malipetek.rentalmanagement`. */
const STORE_APP_ID = /^[A-Za-z][A-Za-z0-9_-]*(\.[A-Za-z0-9_-]+)+$/;

function parseStoreTarget(body: Record<string, unknown>): StoreTarget | { error: string } {
  const provider = body.provider as 'app-store' | 'google-play';
  const kind = STORE_KIND[provider];
  if (body.kind !== undefined && body.kind !== kind) return { error: 'bad_kind' };
  const name = typeof body.name === 'string' ? body.name.trim() : '';
  if (name.length > 155 || !STORE_APP_ID.test(name)) return { error: 'bad_name' };
  const branch = body.productionBranch === undefined || body.productionBranch === '' ? 'main' : body.productionBranch;
  if (typeof branch !== 'string' || !BRANCH.test(branch)) return { error: 'bad_branch' };
  const builds = body.builds === undefined ? 'manual' : body.builds;
  if (builds !== 'provider' && builds !== 'fleet' && builds !== 'manual') return { error: 'bad_builds' };
  // Only the App Store has a store-side CI (Xcode Cloud).
  if (builds === 'provider' && provider !== 'app-store') return { error: 'bad_builds' };
  const target: StoreTarget = { provider, kind, name, productionBranch: branch, builds };
  if (body.account !== undefined && body.account !== null && body.account !== '') {
    const account = typeof body.account === 'string' ? body.account.trim() : '';
    if (!account || account.length > 120) return { error: 'bad_account' };
    target.account = account;
  }
  return target;
}

/** The project owner's Cloudflare grant, as the admin sees it. */
/** A grant the project may use; `owner` when it is the project owner's own. */
export type ConnectionSummary = { id: number; email: string; accounts: { id: string; name: string }[]; owner?: boolean };

/**
 * Which of the owner's grants a project's hosting is read with: the one asked
 * for, else the one the target already uses, else the owner's newest. The
 * caller passes only the owner's live grants (rule 2: credentials come from
 * the project owner, never another user), so that is all this can pick. Null
 * when the owner has none.
 */
export function pickConnection(
  connections: ConnectionSummary[],
  { requested, target }: { requested?: number | null; target?: DeployTarget | null },
): ConnectionSummary | null {
  const byId = (id: number | null | undefined) => (id ? connections.find((c) => c.id === id) ?? null : null);
  return byId(requested) ?? byId(target?.connectionId) ?? connections[0] ?? null;
}

export type Listing<T> = { ok: true; items: T[] } | { ok: false; error: string; permission?: string };

/**
 * Whether the provider builds this Pages project itself from a connected Git
 * repository. `repo` is `owner/name` as the provider reports it, null for a
 * direct-upload project; `previews` is whether branch pushes get preview
 * builds (`preview_deployment_setting` — 'all', 'none', or 'preview_branches'
 * gated on `preview_branch_includes`).
 */
export type PagesSource = { type: 'github' | 'gitlab' | null; repo: string | null; productionBranch: string | null; previews: boolean };
export type PagesProject = { name: string; subdomain: string | null; productionBranch: string | null; domains: string[]; source: PagesSource };
export type WorkerScript = { name: string; tag: string | null; modifiedOn: string | null };
/**
 * A Worker that Workers Builds builds from a connected Git repository. `repo`
 * is `owner/name` as the provider reports it; `previews` is whether
 * non-production branches get preview builds.
 */
export type WorkerBuild = { name: string; repo: string; productionBranch: string | null; previews: boolean };

type Fetch = typeof fetch;
const API = 'https://api.cloudflare.com/client/v4';
const TIMEOUT_MS = 10_000;

/**
 * Where the Cloudflare REST calls go. `env.CF_API_BASE` wins over
 * `env.CLOUDFLARE_API_BASE` (both are for the local end-to-end harness); with
 * neither, the real API. Trailing slashes are dropped so a base never yields
 * `//accounts`.
 */
export function cloudflareApiBase(env?: Env | null): string {
  return (env?.CF_API_BASE || env?.CLOUDFLARE_API_BASE || API).replace(/\/+$/, '');
}

/** Per-call overrides: an `env` to read the base from, or the base itself. */
export type HostingCall = { env?: Env; apiBase?: string };

const baseOf = (options?: HostingCall | string): string => {
  const explicit = typeof options === 'string' ? options : options?.apiBase;
  const env = typeof options === 'string' ? undefined : options?.env;
  return (explicit || cloudflareApiBase(env)).replace(/\/+$/, '');
};

/** The permission a refused call needs, in the words the token form uses. */
const NEEDS = {
  pages: 'Cloudflare Pages: Read (Edit to deploy)',
  workers: 'Workers Scripts: Read (Edit to deploy)',
  builds: 'Workers Builds Configuration: Read',
} as const;

async function call(fetchImpl: Fetch, token: string, path: string, options?: HostingCall | string): Promise<{ status: number; body: any }> {
  const signal = AbortSignal.timeout(TIMEOUT_MS);
  try {
    const res = await fetchImpl(`${baseOf(options)}${path}`, { headers: { authorization: `Bearer ${token}` }, signal });
    let body: any = null;
    try { body = await res.json(); } catch { body = null; }
    return { status: res.status, body };
  } catch {
    return { status: 0, body: null };
  }
}

/** A failed call, said without echoing anything the caller sent. */
function failure(status: number, body: any, permission: string): { ok: false; error: string; permission?: string } {
  if (status === 0) return { ok: false, error: 'Cloudflare did not answer in time.' };
  const code = Number(body?.errors?.[0]?.code);
  // 10000 is Cloudflare's "Authentication error": the token lacks the permission.
  if (status === 401 || status === 403 || code === 10000) return { ok: false, error: 'The token is not allowed to read this.', permission };
  return { ok: false, error: `Cloudflare answered ${status}.` };
}

/** A Pages project's `source`, as Cloudflare's API reports it (null-ish fields when it is not git-connected). */
function pagesSource(p: any): PagesSource {
  const type = p?.source?.type === 'github' || p?.source?.type === 'gitlab' ? p.source.type : null;
  const config = p?.source?.config;
  const owner = typeof config?.owner === 'string' ? config.owner : '';
  const repo = typeof config?.repo_name === 'string' ? config.repo_name : '';
  const setting = config?.preview_deployment_setting;
  return {
    type,
    repo: type && owner && repo ? `${owner}/${repo}` : null,
    productionBranch: typeof config?.production_branch === 'string' ? config.production_branch : null,
    previews: type !== null && (setting === 'preview_branches'
      ? (Array.isArray(config?.preview_branch_includes) ? config.preview_branch_includes.length > 0 : false)
      : setting !== 'none'),
  };
}

/** The account's Pages projects, each with its production branch, domains and whether the provider builds it from Git. */
export async function listPages(accountId: string, token: string, fetchImpl: Fetch = fetch, options?: HostingCall | string): Promise<Listing<PagesProject>> {
  const { status, body } = await call(fetchImpl, token, `/accounts/${encodeURIComponent(accountId)}/pages/projects`, options);
  if (status !== 200 || body?.success !== true) return failure(status, body, NEEDS.pages);
  const items = (Array.isArray(body.result) ? body.result : []).map((p: any) => ({
    name: String(p?.name ?? ''),
    subdomain: typeof p?.subdomain === 'string' ? p.subdomain : null,
    productionBranch: typeof p?.production_branch === 'string' ? p.production_branch : null,
    domains: Array.isArray(p?.domains) ? p.domains.filter((d: unknown) => typeof d === 'string') : [],
    source: pagesSource(p),
  })).filter((p: PagesProject) => p.name);
  return { ok: true, items };
}

/** The account's Worker scripts, newest change first. */
export async function listWorkers(accountId: string, token: string, fetchImpl: Fetch = fetch, options?: HostingCall | string): Promise<Listing<WorkerScript>> {
  const { status, body } = await call(fetchImpl, token, `/accounts/${encodeURIComponent(accountId)}/workers/scripts`, options);
  if (status !== 200 || body?.success !== true) return failure(status, body, NEEDS.workers);
  const items = (Array.isArray(body.result) ? body.result : [])
    .map((s: any) => ({
      name: String(s?.id ?? ''),
      tag: typeof s?.tag === 'string' && s.tag ? s.tag : null,
      modifiedOn: typeof s?.modified_on === 'string' ? s.modified_on : null,
    }))
    .filter((s: WorkerScript) => s.name)
    .sort((a: WorkerScript, b: WorkerScript) => String(b.modifiedOn ?? '').localeCompare(String(a.modifiedOn ?? '')));
  return { ok: true, items };
}

/** How many Workers one hosting read asks Workers Builds about. */
const BUILD_READS = 30;

/**
 * The account's Workers that Workers Builds builds from a Git repository. The
 * Builds API names a Worker by its tag; a 404 is a Worker with no repository
 * connected. A refusal fails the whole listing with the permission it needs:
 * a grant from before Workers Builds was asked for has to be reconnected.
 */
export async function listWorkerBuilds(
  accountId: string,
  token: string,
  workers: WorkerScript[],
  fetchImpl: Fetch = fetch,
  options?: HostingCall | string,
): Promise<Listing<WorkerBuild>> {
  const tagged = workers.filter((w) => w.tag).slice(0, BUILD_READS);
  const answers = await Promise.all(tagged.map(async (w) => ({
    worker: w,
    ...(await call(fetchImpl, token, `/accounts/${encodeURIComponent(accountId)}/builds/workers/${encodeURIComponent(String(w.tag))}`, options)),
  })));
  const items: WorkerBuild[] = [];
  for (const { worker, status, body } of answers) {
    if (status === 404) continue;
    if (status !== 200 || body?.success === false) return failure(status, body, NEEDS.builds);
    const git = (body?.result ?? body)?.git_repository;
    const owner = typeof git?.provider_account_name === 'string' ? git.provider_account_name : '';
    const repo = typeof git?.repo_name === 'string' ? git.repo_name : '';
    if (!owner || !repo || (git?.provider_type !== 'github' && git?.provider_type !== 'gitlab')) continue;
    items.push({
      name: worker.name,
      repo: `${owner}/${repo}`,
      productionBranch: typeof git?.branch === 'string' && git.branch ? git.branch : null,
      previews: (body?.result ?? body)?.previews_enabled === true,
    });
  }
  return { ok: true, items };
}

/**
 * What answers each of the account's domains: a Worker route or custom
 * domain names its script, a CNAME to `<name>.pages.dev` names a Pages
 * project, anything else is named by its DNS target. This is how a Pages site
 * is found with a grant that may not list Pages.
 */
export type ServedBy = { host: string; kind: 'workers' | 'pages' | 'dns'; name: string; via: string };

export async function listDomains(accountId: string, token: string, fetchImpl: Fetch = fetch, options?: HostingCall | string): Promise<Listing<ServedBy>> {
  const zones = await call(fetchImpl, token, `/zones?account.id=${encodeURIComponent(accountId)}&per_page=50`, options);
  if (zones.status !== 200 || zones.body?.success !== true) return failure(zones.status, zones.body, 'Zone: Read');
  const items: ServedBy[] = [];
  const seen = new Set<string>();
  const add = (entry: ServedBy) => {
    const key = `${entry.host} ${entry.kind} ${entry.name}`;
    if (!seen.has(key)) { seen.add(key); items.push(entry); }
  };
  const custom = await call(fetchImpl, token, `/accounts/${encodeURIComponent(accountId)}/workers/domains`, options);
  if (custom.status === 200 && Array.isArray(custom.body?.result)) {
    for (const d of custom.body.result) if (d?.hostname && d?.service) add({ host: String(d.hostname), kind: 'workers', name: String(d.service), via: 'Worker custom domain' });
  }
  for (const zone of (Array.isArray(zones.body.result) ? zones.body.result : []).slice(0, 20)) {
    const zoneId = encodeURIComponent(String(zone?.id ?? ''));
    if (!zoneId) continue;
    const [routes, dns] = await Promise.all([
      call(fetchImpl, token, `/zones/${zoneId}/workers/routes`, options),
      call(fetchImpl, token, `/zones/${zoneId}/dns_records?per_page=100`, options),
    ]);
    if (routes.status === 200 && Array.isArray(routes.body?.result)) {
      for (const r of routes.body.result) if (r?.pattern && r?.script) add({ host: String(r.pattern), kind: 'workers', name: String(r.script), via: 'Worker route' });
    }
    if (dns.status === 200 && Array.isArray(dns.body?.result)) {
      for (const r of dns.body.result) {
        if (!r?.name || !['CNAME', 'A', 'AAAA'].includes(r?.type)) continue;
        const content = String(r.content ?? '');
        const pages = /^([a-z0-9-]+)\.pages\.dev\.?$/i.exec(content);
        if (pages) add({ host: String(r.name), kind: 'pages', name: pages[1].toLowerCase(), via: `CNAME ${content}` });
        else if (r.type === 'CNAME' || String(r.name) === String(zone?.name)) add({ host: String(r.name), kind: 'dns', name: content, via: `${r.type} ${content}${r.proxied ? ' (proxied)' : ''}` });
      }
    }
  }
  return { ok: true, items };
}

/**
 * `owner/name` (lowercased) from a stored `projects.repo` GitHub URL —
 * `https://github.com/o/n(.git)` or `git@github.com:o/n(.git)` — or null for
 * anything else. Compared case-insensitively: GitHub names are.
 */
export function normalizeRepo(repo: string | null | undefined): string | null {
  const text = (repo ?? '').trim();
  const match =
    /^https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/i.exec(text) ??
    /^git@github\.com:([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?$/i.exec(text);
  return match ? `${match[1]}/${match[2]}`.toLowerCase() : null;
}

/**
 * The Pages project or Worker the provider itself builds, said the way the
 * fleet and the superagent need it. Only an unambiguous answer counts.
 *
 * First choice: exactly one git-connected Pages project or Worker whose repo
 * is the project's. Otherwise, when the project's site is already live there
 * (exactly one git-built resource serves a custom domain, or is the current
 * deploy target) from another repo, that resource is named with `repoDiffers`:
 * the code lives in `repo`, not in what the project records (an onboarding
 * stub, a fork), and adopting it means recording `repo` too (rule 4: onboarding
 * adopts what the client already has).
 */
export type ProviderBuilt = {
  provider: 'cloudflare';
  kind: 'pages' | 'workers';
  name: string;
  productionBranch: string | null;
  builds: 'provider';
  /** `owner/name` the provider builds from, lowercased. */
  repo: string;
  /** The provider builds from `repo`, which is not the project's recorded repo. */
  repoDiffers?: true;
};

type Built = { kind: 'pages' | 'workers'; name: string; repo: string; productionBranch: string | null; live: boolean };

const servesCustomDomain = (p: PagesProject) => p.domains.some((d) => !/\.pages\.dev$/i.test(d));

export function detectProviderBuild(
  pages: PagesProject[] | null | undefined,
  projectRepo: string | null,
  {
    served = [],
    servedWorkers = [],
    workers = [],
    target = null,
  }: { served?: string[]; servedWorkers?: string[]; workers?: WorkerBuild[] | null; target?: DeployTarget | null } = {},
): ProviderBuilt | null {
  const servedPages = new Set(served.map((n) => n.toLowerCase()));
  const servedScripts = new Set(servedWorkers.map((n) => n.toLowerCase()));
  const isTarget = (kind: 'pages' | 'workers', name: string) => target?.kind === kind && target.name === name;
  const built: Built[] = [
    ...(pages ?? [])
      .filter((p) => typeof p.source.repo === 'string' && p.source.repo !== '')
      .map((p) => ({
        kind: 'pages' as const, name: p.name, repo: String(p.source.repo).toLowerCase(),
        productionBranch: p.source.productionBranch ?? p.productionBranch,
        live: servesCustomDomain(p) || servedPages.has(p.name.toLowerCase()) || isTarget('pages', p.name),
      })),
    ...(workers ?? []).map((w) => ({
      kind: 'workers' as const, name: w.name, repo: w.repo.toLowerCase(), productionBranch: w.productionBranch,
      live: servedScripts.has(w.name.toLowerCase()) || isTarget('workers', w.name),
    })),
  ];
  const said = (b: Built, extra: Partial<ProviderBuilt> = {}): ProviderBuilt => ({
    provider: 'cloudflare', kind: b.kind, name: b.name, productionBranch: b.productionBranch, builds: 'provider', repo: b.repo, ...extra,
  });
  const matches = projectRepo ? built.filter((b) => b.repo === projectRepo) : [];
  if (matches.length === 1) return said(matches[0]);
  if (matches.length > 1) return null;
  const live = built.filter((b) => b.live);
  return live.length === 1 ? said(live[0], { repoDiffers: true }) : null;
}

/** The Worker every EveryApp Gateway runs as. */
export const EVERYAPP_GATEWAY_WORKER = 'every-app-gateway';
const EVERYAPP_APP_WORKER = /^every-[a-z0-9]+-(?<appId>[a-z][a-z0-9-]+)$/;

/** What `detectEveryApp` found in the account; a suggestion until `everyapp status --json` agrees. */
export type DetectedEveryApp = {
  provider: 'everyapp';
  gatewayWorker: typeof EVERYAPP_GATEWAY_WORKER;
  gatewayDomain: string;
  /** App ids guessed from Worker names; `status.apps[]` decides. */
  appCandidates: string[];
};

/**
 * An existing EveryApp Gateway in the client's account, read from the same
 * listings the hosting picker already makes with the owner's grant — so
 * adopting it is a read (rule 4) and nothing is written to the account.
 *
 * Only an unambiguous answer counts, as in `detectProviderBuild`: exactly one
 * `every-app-gateway` Worker (in the scripts or named by a custom domain) and
 * exactly one custom domain serving it. Zero or several gives null so a
 * person picks.
 */
export function detectEveryApp(
  workers: WorkerScript[] | null | undefined,
  domains: ServedBy[] | null | undefined,
): DetectedEveryApp | null {
  const scripts = workers ?? [];
  const served = domains ?? [];
  const gatewayScripts = scripts.filter((w) => w.name === EVERYAPP_GATEWAY_WORKER).length;
  const gatewayHosts = [...new Set(
    served
      .filter((d) => d.kind === 'workers' && d.name === EVERYAPP_GATEWAY_WORKER && d.via === 'Worker custom domain')
      .map((d) => d.host.toLowerCase().replace(/\.$/, '')),
  )];
  if (gatewayScripts > 1) return null;
  if (gatewayScripts === 0 && gatewayHosts.length === 0) return null;
  if (gatewayHosts.length !== 1) return null;
  const appCandidates = [...new Set(
    scripts
      .filter((w) => w.name !== EVERYAPP_GATEWAY_WORKER)
      .map((w) => EVERYAPP_APP_WORKER.exec(w.name)?.groups?.appId ?? null)
      .filter((id): id is string => Boolean(id)),
  )].sort();
  return { provider: 'everyapp', gatewayWorker: EVERYAPP_GATEWAY_WORKER, gatewayDomain: gatewayHosts[0], appCandidates };
}

/**
 * A deploy target moved onto a new grant of the same owner, or null when it
 * stays as it is. Only a target whose grant is gone (revoked or deleted) moves,
 * and only when the new grant still reaches the target's account: reconnecting
 * Cloudflare must not leave deploys pointing at the grant it replaced.
 */
export function repointTarget(
  target: DeployTarget | null,
  liveConnectionIds: number[],
  connectionId: number,
  accounts: { id: string }[],
): DeployTarget | null {
  if (!target?.connectionId || target.connectionId === connectionId) return null;
  if (liveConnectionIds.includes(target.connectionId)) return null;
  if (!accounts.some((a) => a.id === target.accountId)) return null;
  return { ...target, connectionId };
}

const NAME = /^[a-z0-9][a-z0-9-]{0,62}$/;
const BRANCH = /^[A-Za-z0-9._/-]{1,100}$/;
const GATEWAY_DOMAIN = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;
const APP_ID = /^[a-z][a-z0-9-]{1,48}$/;
const ACCOUNT_ID = /^[0-9a-f]{32}$/;

/**
 * `apps.client.com` is a gateway domain; `client.com` (a zone apex) and
 * anything with a scheme, port, path or trailing dot is not. A two-label
 * public suffix such as `co.uk` makes `client.co.uk` an apex too.
 */
export function isGatewayDomain(raw: unknown): raw is string {
  if (typeof raw !== 'string' || raw.length > 253 || !GATEWAY_DOMAIN.test(raw)) return false;
  const labels = raw.split('.');
  const twoLabelSuffix = labels.length >= 2 && /^(co|com|org|net|ac|gov|edu)$/.test(labels[labels.length - 2]) && labels[labels.length - 1].length === 2;
  return labels.length > (twoLabelSuffix ? 3 : 2);
}

function parseEveryAppTarget(body: Record<string, unknown>): EveryAppTarget | { error: string } {
  const kind = body.kind === undefined ? 'app' : body.kind;
  if (kind !== 'gateway' && kind !== 'app') return { error: 'bad_kind' };
  const gatewayDomain = typeof body.gatewayDomain === 'string' ? body.gatewayDomain.trim().toLowerCase() : '';
  if (!isGatewayDomain(gatewayDomain)) return { error: 'bad_gateway_domain' };
  const appId = typeof body.appId === 'string' ? body.appId.trim() : '';
  if (!APP_ID.test(appId)) return { error: 'bad_app_id' };
  const branch = body.productionBranch === undefined || body.productionBranch === '' ? 'main' : body.productionBranch;
  if (typeof branch !== 'string' || !BRANCH.test(branch)) return { error: 'bad_branch' };
  // EveryApp builds through `everyapp deploy` on a fleet node; the provider never builds it.
  if (body.builds !== undefined && body.builds !== 'fleet') return { error: 'bad_builds' };
  const connectionId = Number(body.connectionId);
  if (body.connectionId === undefined || body.connectionId === null || !Number.isInteger(connectionId) || connectionId <= 0) return { error: 'bad_connection' };
  const accountId = typeof body.accountId === 'string' ? body.accountId.trim() : '';
  if (!ACCOUNT_ID.test(accountId)) return { error: 'bad_account' };
  if (body.access !== 'on' && body.access !== 'off') return { error: 'bad_access' };
  return {
    provider: 'everyapp',
    kind,
    name: kind === 'gateway' ? EVERYAPP_GATEWAY_WORKER : appId,
    gatewayDomain,
    appId,
    productionBranch: branch,
    accountId,
    connectionId,
    access: body.access,
    adopted: body.adopted === true,
    builds: 'fleet',
  };
}

/**
 * A deploy target from a request body, or an error key. `null` clears it.
 * @returns the target, `null`, or `{ error }`.
 */
export function parseDeployTarget(raw: unknown): DeployTarget | null | { error: string } {
  if (raw === null) return null;
  if (!raw || typeof raw !== 'object') return { error: 'bad_target' };
  const body = raw as Record<string, unknown>;
  if (body.provider === 'everyapp') return parseEveryAppTarget(body);
  if (body.provider === 'app-store' || body.provider === 'google-play') return parseStoreTarget(body);
  if (body.provider !== undefined && body.provider !== 'cloudflare') return { error: 'bad_provider' };
  const kind = body.kind;
  if (kind !== 'pages' && kind !== 'workers') return { error: 'bad_kind' };
  const name = typeof body.name === 'string' ? body.name.trim() : '';
  if (!NAME.test(name)) return { error: 'bad_name' };
  const branch = body.productionBranch === undefined || body.productionBranch === '' ? 'main' : body.productionBranch;
  if (typeof branch !== 'string' || !BRANCH.test(branch)) return { error: 'bad_branch' };
  if (body.builds !== undefined && body.builds !== 'provider' && body.builds !== 'fleet') return { error: 'bad_builds' };
  const target: CloudflareTarget = { provider: 'cloudflare', kind, name, productionBranch: branch, builds: body.builds === 'provider' ? 'provider' : 'fleet' };
  if (body.connectionId !== undefined && body.connectionId !== null) {
    const connectionId = Number(body.connectionId);
    const accountId = typeof body.accountId === 'string' ? body.accountId.trim() : '';
    if (!Number.isInteger(connectionId) || connectionId <= 0) return { error: 'bad_connection' };
    if (!/^[0-9a-f]{32}$/.test(accountId)) return { error: 'bad_account' };
    Object.assign(target, { connectionId, accountId });
  }
  return target;
}

/** The stored column, read back; anything unreadable is no target. */
export function readDeployTarget(stored: string | null | undefined): DeployTarget | null {
  if (!stored) return null;
  try {
    const parsed = parseDeployTarget(JSON.parse(stored));
    return parsed && !('error' in parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * What a fleet run is told about the target, as environment variables beside
 * the Cloudflare credential: the agent deploys previews to its ticket branch
 * and production to the production branch.
 */
/** The everyapp CLI version every fleet run pins (never `latest`: the CLI migrates the Gateway's D1). */
export const EVERYAPP_CLI_VERSION = '0.4.3';

export function deployTargetEnv(target: DeployTarget | null, options: { everyappVersion?: string } = {}): Record<string, string> {
  if (!target) return {};
  if (target.provider === 'everyapp') {
    // No EveryApp value rides here: the Gateway holds every key and setting.
    return {
      PTECH_DEPLOY_PROVIDER: 'everyapp',
      PTECH_DEPLOY_KIND: target.kind,
      PTECH_DEPLOY_NAME: target.name,
      PTECH_DEPLOY_GATEWAY: target.gatewayDomain,
      PTECH_DEPLOY_APP_ID: target.appId,
      PTECH_DEPLOY_PRODUCTION_BRANCH: target.productionBranch,
      PTECH_DEPLOY_BUILDS: 'fleet',
      PTECH_EVERYAPP_VERSION: options.everyappVersion || EVERYAPP_CLI_VERSION,
    };
  }
  return {
    PTECH_DEPLOY_PROVIDER: target.provider,
    PTECH_DEPLOY_KIND: target.kind,
    PTECH_DEPLOY_NAME: target.name,
    PTECH_DEPLOY_PRODUCTION_BRANCH: target.productionBranch,
    PTECH_DEPLOY_BUILDS: target.builds ?? 'fleet',
    ...(target.provider === 'app-store' || target.provider === 'google-play'
      ? { PTECH_DEPLOY_APP_ID: target.name, ...(target.account ? { PTECH_DEPLOY_ACCOUNT: target.account } : {}) }
      : {}),
  };
}
