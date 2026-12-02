/*
 * Automated build-pipeline detection and Xcode Cloud workflow creation.
 *
 * Inspects a project's existing CI across the connections it already holds
 * (GitHub App OAuth + App Store Connect API key + Expo token):
 *   - Xcode Cloud (ciProducts, ciWorkflows, ciBuildRuns) via ASC API
 *   - GitHub Actions (.github/workflows/*.yml) via GitHub App installation token
 *   - Expo EAS (eas.json + EXPO_TOKEN)
 *
 * Also creates a TestFlight Archive workflow directly in Xcode Cloud when the
 * app's GitHub repo is linked to Xcode Cloud.
 */
import { GH_API, ghHeaders, installationToken, repoParts } from './ghapp.ts';
import { signAppStoreConnectJwt } from './integrations.ts';
import { openProjectSecret } from './projectAccess.ts';
import { parseSolutions } from './solutions.ts';
import type { Env } from './shared.ts';

const ASC_API = 'https://api.appstoreconnect.apple.com/v1';
const REQUEST_TIMEOUT_MS = 10_000;

export type CiProviderId = 'xcode-cloud' | 'github-actions' | 'eas';

export interface XcodeCloudProduct {
  id: string;
  name: string;
  bundleId: string | null;
  repoName: string | null;
  repoId: string | null;
  defaultBranch: string | null;
  matched: boolean;
}

export interface XcodeCloudWorkflow {
  id: string;
  name: string;
  enabled: boolean;
  productId: string;
}

export interface XcodeCloudBuild {
  number: number;
  state: string;
  completionStatus: string | null;
  createdAt: string | null;
}

export interface ProjectPipelines {
  projectId: string;
  solutions: string[];
  githubConnected: boolean;
  repo: string | null;
  xcodeContainers: string[];
  xcodeCloud: {
    ascConnected: boolean;
    keyType: 'team' | 'individual' | null;
    linked: boolean;
    products: XcodeCloudProduct[];
    workflows: XcodeCloudWorkflow[];
    latestBuild: XcodeCloudBuild | null;
    error: string | null;
  };
  githubActions: {
    detected: boolean;
    workflows: string[];
    error: string | null;
  };
  eas: {
    detected: boolean;
    tokenConnected: boolean;
  };
  active: CiProviderId[];
  hasCloudBuilds: boolean;
  recommended: CiProviderId;
  xcodeCloudSetupUrl: string;
}

export interface CreateXcodeCloudWorkflowInput {
  productId?: string;
  name?: string;
  branch?: string;
  scheme?: string;
  containerFilePath?: string;
  testFlight?: boolean;
}

export interface PipelineDeps {
  fetchImpl?: typeof fetch;
  getGitHubToken?: (env: Env, installationId: number, repositories?: string[]) => Promise<{ token: string }>;
}

interface ProjectRow {
  id: string;
  name: string;
  slug: string;
  repo: string | null;
  solutions: string | null;
  github_installation_id: number | null;
}

const normalizeName = (text: string | null | undefined) =>
  String(text ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');

async function fetchJson(fetchImpl: typeof fetch, url: string, init: RequestInit): Promise<{ ok: boolean; status: number; body: any }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const res = await fetchImpl(url, { ...init, signal: controller.signal });
    const text = await res.text();
    let body: any = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = null;
    }
    return { ok: res.ok, status: res.status, body };
  } finally {
    clearTimeout(timer);
  }
}

function appleErrorDetail(body: any, status: number): string {
  const first = Array.isArray(body?.errors) ? body.errors[0] : null;
  const detail = first?.detail || first?.title;
  return typeof detail === 'string' && detail.trim() ? detail.trim().slice(0, 200) : `App Store Connect returned HTTP ${status}`;
}

async function readSecrets(env: Env, projectId: string, names: string[]): Promise<Record<string, string>> {
  if (!env.SESSION_SECRET || !names.length) return {};
  const placeholders = names.map(() => '?').join(', ');
  const rows = (await env.DB.prepare(
    `SELECT name, value_enc FROM project_secrets WHERE project_id = ? AND name IN (${placeholders})`,
  ).bind(projectId, ...names).all<{ name: string; value_enc: string }>()).results ?? [];
  const entries = await Promise.all(
    rows.map(async (row) => {
      try {
        return [row.name, await openProjectSecret(env, projectId, row.name, row.value_enc)] as const;
      } catch {
        return null;
      }
    }),
  );
  return Object.fromEntries(entries.filter((entry): entry is readonly [string, string] => Boolean(entry)));
}

function matchProduct(
  product: { name: string; bundleId: string | null; repoName: string | null },
  project: ProjectRow,
  parts: { owner: string; name: string } | null,
  totalProducts: number,
): boolean {
  if (parts && product.repoName) {
    const full = `${parts.owner}/${parts.name}`.toLowerCase();
    const repoLower = product.repoName.toLowerCase();
    if (repoLower === full || repoLower.endsWith(`/${parts.name.toLowerCase()}`) || repoLower === parts.name.toLowerCase()) {
      return true;
    }
  }
  const prodNorm = normalizeName(product.name);
  const slugNorm = normalizeName(project.slug);
  const nameNorm = normalizeName(project.name);
  if (prodNorm && (prodNorm === slugNorm || prodNorm === nameNorm)) return true;
  if (product.bundleId) {
    const lastSeg = normalizeName(product.bundleId.split('.').pop());
    if (lastSeg && (lastSeg === slugNorm || lastSeg === nameNorm)) return true;
  }
  return totalProducts === 1;
}

function parseCiProducts(body: any, project: ProjectRow, parts: { owner: string; name: string } | null): XcodeCloudProduct[] {
  const data = Array.isArray(body?.data) ? body.data : [];
  const included = Array.isArray(body?.included) ? body.included : [];
  const appsById = new Map<string, any>();
  const reposById = new Map<string, any>();
  for (const item of included) {
    if (item?.type === 'apps' && item?.id) appsById.set(String(item.id), item);
    if (item?.type === 'scmRepositories' && item?.id) reposById.set(String(item.id), item);
  }
  const raw = data.map((item: any) => {
    const appId = item?.relationships?.app?.data?.id;
    const app = appId ? appsById.get(String(appId)) : null;
    const primaryRepoRel = item?.relationships?.primaryRepositories?.data;
    const firstRepoId = Array.isArray(primaryRepoRel) ? primaryRepoRel[0]?.id : primaryRepoRel?.id;
    const repo = firstRepoId ? reposById.get(String(firstRepoId)) : null;
    const owner = typeof repo?.attributes?.ownerName === 'string' ? repo.attributes.ownerName : '';
    const repoShort = typeof repo?.attributes?.repositoryName === 'string' ? repo.attributes.repositoryName : '';
    const repoName = owner && repoShort ? `${owner}/${repoShort}` : repoShort || null;
    return {
      id: String(item.id),
      name: String(item?.attributes?.name ?? app?.attributes?.name ?? item.id),
      bundleId: typeof app?.attributes?.bundleId === 'string' ? app.attributes.bundleId : null,
      repoName,
      repoId: firstRepoId ? String(firstRepoId) : null,
      defaultBranch: typeof repo?.relationships?.defaultBranch?.data?.id === 'string' ? repo.relationships.defaultBranch.data.id : null,
    };
  });
  return raw.map((item: Omit<XcodeCloudProduct, 'matched'>) => ({
    ...item,
    matched: matchProduct(item, project, parts, raw.length),
  }));
}

async function inspectGitHubRepo(
  env: Env,
  project: ProjectRow,
  parts: { owner: string; name: string },
  deps: PipelineDeps,
): Promise<{ workflows: string[]; easDetected: boolean; xcodeContainers: string[]; error: string | null }> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const getToken = deps.getGitHubToken ?? installationToken;
  try {
    const { token } = await getToken(env, project.github_installation_id!, [parts.name]);
    const headers = ghHeaders(token);
    const [wfRes, rootRes] = await Promise.all([
      fetchJson(fetchImpl, `${GH_API}/repos/${parts.owner}/${parts.name}/contents/.github/workflows`, { method: 'GET', headers }),
      fetchJson(fetchImpl, `${GH_API}/repos/${parts.owner}/${parts.name}/contents`, { method: 'GET', headers }),
    ]);
    const workflows = wfRes.ok && Array.isArray(wfRes.body)
      ? wfRes.body
        .filter((f: any) => f?.type === 'file' && typeof f?.name === 'string' && /\.ya?ml$/i.test(f.name))
        .map((f: any) => String(f.name))
      : [];
    const rootItems = rootRes.ok && Array.isArray(rootRes.body) ? rootRes.body : [];
    const easDetected = rootItems.some((f: any) => f?.type === 'file' && String(f?.name).toLowerCase() === 'eas.json');
    const containers = rootItems
      .filter((f: any) => typeof f?.name === 'string' && /\.(xcworkspace|xcodeproj)$/i.test(f.name))
      .map((f: any) => String(f.name))
      .sort((a: string, b: string) => {
        const aWs = a.toLowerCase().endsWith('.xcworkspace') ? 0 : 1;
        const bWs = b.toLowerCase().endsWith('.xcworkspace') ? 0 : 1;
        return aWs - bWs || a.localeCompare(b);
      });
    const error = !rootRes.ok && rootRes.status !== 404
      ? `GitHub returned HTTP ${rootRes.status}`
      : !wfRes.ok && wfRes.status !== 404
        ? `GitHub workflows check returned HTTP ${wfRes.status}`
        : null;
    return { workflows, easDetected, xcodeContainers: containers, error };
  } catch (err) {
    return {
      workflows: [],
      easDetected: false,
      xcodeContainers: [],
      error: err instanceof Error ? err.message.slice(0, 160) : 'GitHub inspection failed',
    };
  }
}

async function inspectXcodeCloud(
  fields: Record<string, string>,
  project: ProjectRow,
  parts: { owner: string; name: string } | null,
  fetchImpl: typeof fetch,
): Promise<ProjectPipelines['xcodeCloud']> {
  if (!fields.ASC_KEY_ID || !fields.ASC_PRIVATE_KEY) {
    return { ascConnected: false, keyType: null, linked: false, products: [], workflows: [], latestBuild: null, error: null };
  }
  let jwt: string;
  let keyType: 'team' | 'individual';
  try {
    ({ jwt, keyType } = await signAppStoreConnectJwt(fields));
  } catch {
    return { ascConnected: true, keyType: null, linked: false, products: [], workflows: [], latestBuild: null, error: 'Could not sign App Store Connect key' };
  }
  const headers = { Authorization: `Bearer ${jwt}`, Accept: 'application/json' };
  try {
    const prodRes = await fetchJson(fetchImpl, `${ASC_API}/ciProducts?include=app,primaryRepositories&limit=20`, { method: 'GET', headers });
    if (!prodRes.ok) {
      return { ascConnected: true, keyType, linked: false, products: [], workflows: [], latestBuild: null, error: appleErrorDetail(prodRes.body, prodRes.status) };
    }
    const products = parseCiProducts(prodRes.body, project, parts);
    const matched = products.find((p) => p.matched) ?? null;
    if (!matched) {
      return { ascConnected: true, keyType, linked: false, products, workflows: [], latestBuild: null, error: null };
    }
    const [wfRes, buildRes] = await Promise.all([
      fetchJson(fetchImpl, `${ASC_API}/ciProducts/${encodeURIComponent(matched.id)}/workflows?limit=20`, { method: 'GET', headers }),
      fetchJson(fetchImpl, `${ASC_API}/ciProducts/${encodeURIComponent(matched.id)}/buildRuns?limit=3&sort=-number`, { method: 'GET', headers }),
    ]);
    const workflows: XcodeCloudWorkflow[] = wfRes.ok && Array.isArray(wfRes.body?.data)
      ? wfRes.body.data.map((w: any) => ({
        id: String(w.id),
        name: String(w?.attributes?.name ?? w.id),
        enabled: w?.attributes?.isEnabled !== false,
        productId: matched.id,
      }))
      : [];
    const firstBuild = buildRes.ok && Array.isArray(buildRes.body?.data) ? buildRes.body.data[0] : null;
    const latestBuild: XcodeCloudBuild | null = firstBuild
      ? {
        number: Number(firstBuild?.attributes?.number ?? 0),
        state: String(firstBuild?.attributes?.executionProgress ?? 'UNKNOWN'),
        completionStatus: typeof firstBuild?.attributes?.completionStatus === 'string' ? firstBuild.attributes.completionStatus : null,
        createdAt: typeof firstBuild?.attributes?.createdDate === 'string' ? firstBuild.attributes.createdDate : null,
      }
      : null;
    return {
      ascConnected: true,
      keyType,
      linked: Boolean(matched.repoId),
      products,
      workflows,
      latestBuild,
      error: !wfRes.ok ? appleErrorDetail(wfRes.body, wfRes.status) : null,
    };
  } catch (err) {
    return {
      ascConnected: true,
      keyType,
      linked: false,
      products: [],
      workflows: [],
      latestBuild: null,
      error: err instanceof Error ? err.message.slice(0, 160) : 'Xcode Cloud inspection failed',
    };
  }
}

function recommendProvider(solutions: string[]): CiProviderId {
  if (solutions.includes('mobile-ios') || solutions.includes('app-release')) return 'xcode-cloud';
  if (solutions.includes('mobile-cross')) return 'eas';
  return 'github-actions';
}

export async function inspectProjectPipelines(
  env: Env,
  projectId: string,
  deps: PipelineDeps = {},
): Promise<ProjectPipelines | null> {
  const project = await env.DB.prepare(
    'SELECT id, name, slug, repo, solutions, github_installation_id FROM projects WHERE id = ?',
  ).bind(projectId).first<ProjectRow>();
  if (!project) return null;

  const solutions = parseSolutions(project.solutions);
  const parts = repoParts(project.repo);
  const githubConnected = Boolean(parts && project.github_installation_id);
  const secrets = await readSecrets(env, projectId, ['ASC_KEY_ID', 'ASC_ISSUER_ID', 'ASC_PRIVATE_KEY', 'EXPO_TOKEN']);
  const fetchImpl = deps.fetchImpl ?? fetch;

  const [gh, xc] = await Promise.all([
    githubConnected ? inspectGitHubRepo(env, project, parts!, deps) : Promise.resolve({ workflows: [], easDetected: false, xcodeContainers: [], error: null }),
    inspectXcodeCloud(secrets, project, parts, fetchImpl),
  ]);

  const active: CiProviderId[] = [];
  if (xc.workflows.length > 0) active.push('xcode-cloud');
  if (gh.workflows.length > 0) active.push('github-actions');
  if (gh.easDetected) active.push('eas');

  return {
    projectId: project.id,
    solutions,
    githubConnected,
    repo: project.repo,
    xcodeContainers: gh.xcodeContainers,
    xcodeCloud: xc,
    githubActions: {
      detected: gh.workflows.length > 0,
      workflows: gh.workflows,
      error: gh.error,
    },
    eas: {
      detected: gh.easDetected,
      tokenConnected: Boolean(secrets.EXPO_TOKEN),
    },
    active,
    hasCloudBuilds: active.length > 0,
    recommended: recommendProvider(solutions),
    xcodeCloudSetupUrl: 'https://appstoreconnect.apple.com/apps',
  };
}

export async function createXcodeCloudWorkflow(
  env: Env,
  projectId: string,
  input: CreateXcodeCloudWorkflowInput = {},
  deps: PipelineDeps = {},
): Promise<
  | { ok: true; workflow: { id: string; name: string; productId: string; branch: string; containerFilePath: string; scheme: string } }
  | { ok: false; error: string; status?: number }
> {
  const project = await env.DB.prepare(
    'SELECT id, name, slug, repo, solutions, github_installation_id FROM projects WHERE id = ?',
  ).bind(projectId).first<ProjectRow>();
  if (!project) return { ok: false, error: 'not_found', status: 404 };

  const secrets = await readSecrets(env, projectId, ['ASC_KEY_ID', 'ASC_ISSUER_ID', 'ASC_PRIVATE_KEY']);
  if (!secrets.ASC_KEY_ID || !secrets.ASC_PRIVATE_KEY) {
    return { ok: false, error: 'Connect App Store Connect first.', status: 400 };
  }

  const fetchImpl = deps.fetchImpl ?? fetch;
  let jwt: string;
  try {
    ({ jwt } = await signAppStoreConnectJwt(secrets));
  } catch {
    return { ok: false, error: 'Invalid App Store Connect private key.', status: 400 };
  }
  const headers = {
    Authorization: `Bearer ${jwt}`,
    Accept: 'application/json',
    'Content-Type': 'application/json',
  };
  const parts = repoParts(project.repo);

  const prodRes = await fetchJson(fetchImpl, `${ASC_API}/ciProducts?include=app,primaryRepositories&limit=20`, { method: 'GET', headers });
  if (!prodRes.ok) return { ok: false, error: appleErrorDetail(prodRes.body, prodRes.status), status: 502 };
  const products = parseCiProducts(prodRes.body, project, parts);
  const product = input.productId
    ? products.find((p) => p.id === input.productId) ?? null
    : products.find((p) => p.matched) ?? null;
  if (!product || !product.repoId) {
    return {
      ok: false,
      error: 'Xcode Cloud is not linked to this app’s GitHub repository yet. Open App Store Connect → Xcode Cloud → Get Started to grant GitHub access once.',
      status: 409,
    };
  }

  let containerFilePath = typeof input.containerFilePath === 'string' ? input.containerFilePath.trim() : '';
  if (!containerFilePath && parts && project.github_installation_id) {
    const gh = await inspectGitHubRepo(env, project, parts, deps);
    containerFilePath = gh.xcodeContainers[0] ?? '';
  }
  if (!containerFilePath) {
    return { ok: false, error: 'Enter the Xcode project or workspace path (for example App.xcodeproj or App.xcworkspace).', status: 400 };
  }

  const [xcodeRes, macRes] = await Promise.all([
    fetchJson(fetchImpl, `${ASC_API}/ciXcodeVersions?limit=5`, { method: 'GET', headers }),
    fetchJson(fetchImpl, `${ASC_API}/ciMacOsVersions?limit=5`, { method: 'GET', headers }),
  ]);
  const xcodeVersionId = Array.isArray(xcodeRes.body?.data) ? xcodeRes.body.data[0]?.id : null;
  const macOsVersionId = Array.isArray(macRes.body?.data) ? macRes.body.data[0]?.id : null;
  if (!xcodeVersionId || !macOsVersionId) {
    return { ok: false, error: 'Could not read available Xcode Cloud build environments from Apple.', status: 502 };
  }

  const branch = (typeof input.branch === 'string' && input.branch.trim()) ? input.branch.trim() : 'main';
  const name = (typeof input.name === 'string' && input.name.trim()) ? input.name.trim().slice(0, 120) : `PTech TestFlight (${branch})`;
  const scheme = (typeof input.scheme === 'string' && input.scheme.trim()) ? input.scheme.trim() : product.name;
  const distribution = input.testFlight === false ? 'INTERNAL_ONLY' : 'APP_STORE_ELIGIBLE';

  const createRes = await fetchJson(fetchImpl, `${ASC_API}/ciWorkflows`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      data: {
        type: 'ciWorkflows',
        attributes: {
          name,
          description: 'Automated iOS archive and TestFlight workflow created from PTech Admin.',
          isEnabled: true,
          isLockedForEditing: false,
          clean: false,
          containerFilePath,
          branchStartCondition: {
            source: {
              isAllMatch: false,
              patterns: [{ pattern: branch, isPrefix: false }],
            },
            autoCancel: true,
          },
          actions: [
            {
              name: 'Archive - iOS',
              actionType: 'ARCHIVE',
              destination: 'ANY_IOS_DEVICE',
              buildDistributionAudience: distribution,
              platform: 'IOS',
              scheme,
              isRequiredToPass: true,
            },
          ],
        },
        relationships: {
          product: { data: { type: 'ciProducts', id: product.id } },
          repository: { data: { type: 'scmRepositories', id: product.repoId } },
          xcodeVersion: { data: { type: 'ciXcodeVersions', id: String(xcodeVersionId) } },
          macOsVersion: { data: { type: 'ciMacOsVersions', id: String(macOsVersionId) } },
        },
      },
    }),
  });

  if (!createRes.ok) {
    return { ok: false, error: appleErrorDetail(createRes.body, createRes.status), status: createRes.status === 409 ? 409 : 422 };
  }
  const createdId = String(createRes.body?.data?.id ?? '');
  return {
    ok: true,
    workflow: {
      id: createdId,
      name: String(createRes.body?.data?.attributes?.name ?? name),
      productId: product.id,
      branch,
      containerFilePath,
      scheme,
    },
  };
}
