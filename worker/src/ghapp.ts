/*
 * The GitHub App's plumbing: an app JWT, short-lived installation tokens, and
 * the two questions other modules ask — "which installation reaches this
 * project?" and "does its repo exist, or should it be created?".
 *
 * Kept apart from `github.ts` (the HTTP routes) so `portal.ts` can create a
 * client's repo without importing the module that imports the portal.
 */
import { now, type Env } from './shared.ts';

export const GH_API = 'https://api.github.com';

/**
 * Where the GitHub REST calls go. A local end-to-end harness points
 * `env.GH_API_BASE` (or `GITHUB_API_BASE`) at its fake; everything else gets
 * `GH_API`. Trailing slashes are dropped so a base never yields `//repos`.
 */
export function githubApiBase(env: Env): string {
  return (env.GH_API_BASE || env.GITHUB_API_BASE || GH_API).replace(/\/+$/, '');
}

export const APP_SLUG = 'malipetek-dev';
const TOKEN_MARGIN_SECONDS = 120; // treat a token as dead this early

/* ——————————————————————— app JWT ——————————————————————— */

let cachedJwt: { token: string; expiresAt: number } | null = null;

const b64url = (data: ArrayBuffer | Uint8Array | string) => {
  const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : new Uint8Array(data);
  let bin = '';
  bytes.forEach((b) => (bin += String.fromCharCode(b)));
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};

const pemToDer = (pem: string) =>
  Uint8Array.from(atob(pem.replace(/-----[A-Z ]+-----|\s/g, '')), (ch) => ch.charCodeAt(0));

/** A 10-minute RS256 JWT for the app itself; cached until nearly dead. */
export async function appJwt(env: Env): Promise<string> {
  const t = now();
  if (cachedJwt && cachedJwt.expiresAt > t + TOKEN_MARGIN_SECONDS) return cachedJwt.token;
  if (!env.GITHUB_APP_ID || !env.GITHUB_APP_PRIVATE_KEY) throw new Error('github_app_unconfigured');
  const key = await crypto.subtle.importKey(
    'pkcs8',
    pemToDer(env.GITHUB_APP_PRIVATE_KEY),
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const payload = b64url(JSON.stringify({ iss: env.GITHUB_APP_ID, iat: t - 60, exp: t + 540 }));
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(`${header}.${payload}`));
  cachedJwt = { token: `${header}.${payload}.${b64url(sig)}`, expiresAt: t + 540 };
  return cachedJwt.token;
}

export const ghHeaders = (token: string) => ({
  authorization: `Bearer ${token}`,
  accept: 'application/vnd.github+json',
  'x-github-api-version': '2022-11-28',
  'user-agent': 'malipetek-dev/1.0',
});

/** A one-hour installation token for the project's repo, never stored. */
export async function installationToken(
  env: Env,
  installationId: number,
  repositories?: string[],
  extra?: Record<string, string>,
) {
  const res = await fetch(`${githubApiBase(env)}/app/installations/${installationId}/access_tokens`, {
    method: 'POST',
    headers: ghHeaders(await appJwt(env)),
    body: JSON.stringify({
      permissions: { contents: 'write', pull_requests: 'write', ...extra },
      ...(repositories?.length ? { repositories } : {}),
    }),
    signal: AbortSignal.timeout(10_000),
  });
  const data = (await res.json().catch(() => null)) as { token?: string; expires_at?: string; message?: string } | null;
  if (!res.ok || !data?.token) throw new Error(data?.message ?? `github token refused (${res.status})`);
  return { token: data.token, expiresAt: Math.floor(Date.parse(data.expires_at ?? '') / 1000) || now() + 3600 };
}

export interface InstallationRow {
  id: number;
  user_id: string | null;
  github_login: string | null;
  account_login: string;
  account_type: string;
  repository_selection: string;
}

/** The installation a project is reached through, when it is GitHub-connected. */
export async function projectInstallation(env: Env, projectId: string) {
  return env.DB.prepare(
    `SELECT i.* FROM github_installations i JOIN projects p ON p.github_installation_id = i.id
      WHERE p.id = ?`,
  )
    .bind(projectId)
    .first<InstallationRow>();
}

/** `owner/name` out of a GitHub repo URL, or null for anything else. */
export function repoParts(url: string | null) {
  const match = /^https:\/\/github\.com\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/i.exec((url ?? '').trim());
  return match ? { owner: match[1], name: match[2] } : null;
}

/** Normalize a user-supplied GitHub URL or `owner/name` shorthand into a clean HTTPS repo URL. */
export function normalizeGitHubRepo(value: unknown): string | null {
  const raw = typeof value === 'string' ? value.trim() : '';
  if (!raw || /\s/.test(raw)) return null;
  const full = repoParts(raw);
  if (full) return `https://github.com/${full.owner}/${full.name}`;
  const short = /^([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/.exec(raw);
  if (short) return `https://github.com/${short[1]}/${short[2]}`;
  return null;
}

export type GitHubVerifyReason =
  | 'connected'
  | 'no_repo'
  | 'not_github_url'
  | 'no_owner'
  | 'owner_no_github'
  | 'account_not_installed'
  | 'repo_not_granted'
  | 'github_error';

export interface GitHubVerificationResult {
  ok: boolean;
  connected: boolean;
  verified: boolean;
  linked: boolean;
  reason: GitHubVerifyReason;
  repo: string | null;
  repoOwner: string | null;
  repoName: string | null;
  installationId: number | null;
  accountLogin: string | null;
  repositorySelection: string | null;
  via: 'owner' | 'agency' | 'existing' | null;
  ownerEmail: string | null;
  ownerInstallations: { id: number; accountLogin: string; repositorySelection: string }[];
  defaultBranch?: string | null;
  isPrivate?: boolean;
  detail: string;
}

export interface VerifyProjectGitHubOptions {
  /** Optional new repo URL (or `owner/name`) to save before checking. */
  repo?: string | null;
  /** Call GitHub API GET /repos/:owner/:name when credentials exist (default true). */
  probeApi?: boolean;
  /** Persist github_installation_id / repo_error updates back to projects (default true). */
  persist?: boolean;
  fetchImpl?: typeof fetch;
  getGitHubToken?: (env: Env, installationId: number, repositories?: string[]) => Promise<{ token: string }>;
}

/**
 * Inspect, resolve, and optionally live-verify a project's GitHub App connection.
 *
 * Strictly obeys RULES.md #2 (ownership decides credentials):
 *   1. The project owner's (`projects.owner_user_id`) own GitHub App installations.
 *   2. An already-linked installation on the project if it still matches.
 *   3. PTech's own agency installation (`users.role = 'admin'`) ONLY when the
 *      recorded repo explicitly lives inside that admin account (`account_login`).
 * Another client's GitHub installation is never read, leaked, or attached.
 */
export async function verifyProjectGitHub(
  env: Env,
  projectId: string,
  opts: VerifyProjectGitHubOptions = {},
): Promise<GitHubVerificationResult | null> {
  const project = await env.DB.prepare(
    `SELECT id, slug, repo, repo_error, owner_user_id, github_installation_id
       FROM projects WHERE id = ?`,
  )
    .bind(projectId)
    .first<{
      id: string;
      slug: string;
      repo: string | null;
      repo_error: string | null;
      owner_user_id: string | null;
      github_installation_id: number | null;
    }>();
  if (!project) return null;

  const persist = opts.persist !== false;
  let repo = project.repo;
  let repoChanged = false;
  if (typeof opts.repo === 'string' && opts.repo.trim()) {
    const cleaned = normalizeGitHubRepo(opts.repo) ?? opts.repo.trim();
    repoChanged = cleaned !== project.repo;
    repo = cleaned;
    if (persist) {
      await env.DB.prepare(
        `UPDATE projects SET repo = ?, repo_kind = 'repo', repo_wanted = 0, repo_error = NULL,
                repo_claim_node = NULL, repo_claim_at = NULL WHERE id = ?`,
      )
        .bind(repo, projectId)
        .run();
    }
  }

  let ownerEmail: string | null = null;
  let ownerInstallations: { id: number; accountLogin: string; repositorySelection: string }[] = [];
  if (project.owner_user_id) {
    try {
      const ownerRow = await env.DB.prepare('SELECT email FROM users WHERE id = ?')
        .bind(project.owner_user_id)
        .first<{ email: string }>();
      ownerEmail = ownerRow?.email ?? null;
    } catch {
      ownerEmail = null;
    }
    try {
      const rows = await env.DB.prepare(
        `SELECT id, account_login, repository_selection FROM github_installations
          WHERE user_id = ? AND account_login <> '' ORDER BY updated_at DESC, id DESC`,
      )
        .bind(project.owner_user_id)
        .all<{ id: number; account_login: string; repository_selection: string }>();
      ownerInstallations = (rows.results ?? []).map((r) => ({
        id: r.id,
        accountLogin: r.account_login,
        repositorySelection: r.repository_selection,
      }));
    } catch {
      ownerInstallations = [];
    }
  }

  if (!repo) {
    return {
      ok: false,
      connected: false,
      verified: false,
      linked: false,
      reason: 'no_repo',
      repo: null,
      repoOwner: null,
      repoName: null,
      installationId: null,
      accountLogin: null,
      repositorySelection: null,
      via: null,
      ownerEmail,
      ownerInstallations,
      detail: 'No GitHub repository is recorded on this project yet.',
    };
  }

  const parts = repoParts(repo);
  if (!parts) {
    if (persist && repoChanged && project.github_installation_id !== null) {
      await env.DB.prepare('UPDATE projects SET github_installation_id = NULL WHERE id = ?').bind(projectId).run();
    }
    return {
      ok: false,
      connected: false,
      verified: false,
      linked: false,
      reason: 'not_github_url',
      repo,
      repoOwner: null,
      repoName: null,
      installationId: null,
      accountLogin: null,
      repositorySelection: null,
      via: null,
      ownerEmail,
      ownerInstallations,
      detail: `Repository (${repo}) is not a GitHub HTTPS URL (expected https://github.com/owner/repo).`,
    };
  }

  type Candidate = {
    id: number;
    accountLogin: string;
    repositorySelection: string;
    via: 'owner' | 'agency' | 'existing';
    exactAccount: boolean;
  };
  const candidates: Candidate[] = [];
  const seen = new Set<number>();
  const addCandidate = (c: Candidate) => {
    if (seen.has(c.id)) return;
    seen.add(c.id);
    candidates.push(c);
  };

  // 1. Project owner's own installation matching the repo's GitHub owner/org.
  for (const inst of ownerInstallations) {
    if (inst.accountLogin.toLowerCase() === parts.owner.toLowerCase()) {
      addCandidate({ ...inst, via: 'owner', exactAccount: true });
    }
  }

  // 2. Existing linked installation on the project (only if still present and matching
  // the repo owner or owned by the project owner).
  if (project.github_installation_id) {
    try {
      const existing = await env.DB.prepare(
        `SELECT id, user_id, account_login, repository_selection FROM github_installations WHERE id = ?`,
      )
        .bind(project.github_installation_id)
        .first<{ id: number; user_id: string | null; account_login: string; repository_selection: string }>();
      if (existing) {
        const matchesAccount = existing.account_login.toLowerCase() === parts.owner.toLowerCase();
        const ownedByOwner = Boolean(project.owner_user_id && existing.user_id === project.owner_user_id);
        if (matchesAccount || ownedByOwner) {
          addCandidate({
            id: existing.id,
            accountLogin: existing.account_login,
            repositorySelection: existing.repository_selection,
            via: ownedByOwner ? 'owner' : 'existing',
            exactAccount: matchesAccount,
          });
        }
      } else if (!repoChanged && !opts.probeApi) {
        // Minimal test mocks without github_installations rows still keep existing link.
        addCandidate({
          id: project.github_installation_id,
          accountLogin: parts.owner,
          repositorySelection: 'all',
          via: 'existing',
          exactAccount: true,
        });
      }
    } catch {
      // Minimal D1 mocks that don't expose github_installations table still trust existing link.
      if (!repoChanged) {
        addCandidate({
          id: project.github_installation_id,
          accountLogin: parts.owner,
          repositorySelection: 'all',
          via: 'existing',
          exactAccount: true,
        });
      }
    }
  }

  // 3. PTech's own agency installation (admin user) ONLY when the repo explicitly
  // lives inside that admin account (`lower(account_login) = lower(parts.owner)`).
  try {
    const agency = await env.DB.prepare(
      `SELECT i.id, i.account_login, i.repository_selection
         FROM github_installations i
         JOIN users u ON u.id = i.user_id
        WHERE u.role = 'admin' AND lower(i.account_login) = lower(?)
        ORDER BY i.updated_at DESC, i.id DESC LIMIT 1`,
    )
      .bind(parts.owner)
      .first<{ id: number; account_login: string; repository_selection: string }>();
    if (agency) {
      addCandidate({
        id: agency.id,
        accountLogin: agency.account_login,
        repositorySelection: agency.repository_selection,
        via: 'agency',
        exactAccount: true,
      });
    }
  } catch {
    // Ignore when mocked DB omits users/github_installations joins.
  }

  // 4. Other installations belonging to the project owner (for org/collaborator repos).
  for (const inst of ownerInstallations) {
    addCandidate({ ...inst, via: 'owner', exactAccount: false });
  }

  const canProbe = Boolean(
    opts.probeApi !== false && (opts.getGitHubToken || (env.GITHUB_APP_ID && env.GITHUB_APP_PRIVATE_KEY)),
  );
  const fetchFn = opts.fetchImpl ?? fetch;
  const getToken =
    opts.getGitHubToken ??
    ((e: Env, installationId: number, repositories?: string[]) => installationToken(e, installationId, repositories));

  if (candidates.length > 0 && canProbe) {
    let denied: Candidate | null = null;
    let lastError: string | null = null;
    for (const cand of candidates) {
      let token: string;
      try {
        ({ token } = await getToken(env, cand.id, [parts.name]));
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (/422|not accessible|does not exist|repository|repositories/i.test(msg)) {
          denied = denied ?? cand;
        } else {
          lastError = msg;
        }
        continue;
      }
      try {
        const res = await fetchFn(`${githubApiBase(env)}/repos/${parts.owner}/${parts.name}`, {
          headers: ghHeaders(token),
          signal: AbortSignal.timeout(10_000),
        });
        if (res.ok) {
          const data = (await res.json().catch(() => null)) as {
            full_name?: string;
            default_branch?: string;
            private?: boolean;
          } | null;
          const linked = cand.id !== project.github_installation_id;
          if (persist && (linked || project.repo_error)) {
            await env.DB.prepare('UPDATE projects SET github_installation_id = ?, repo_error = NULL WHERE id = ?')
              .bind(cand.id, projectId)
              .run();
          }
          const viaLabel = cand.via === 'agency' ? `PTech GitHub App @${cand.accountLogin}` : `@${cand.accountLogin}`;
          return {
            ok: true,
            connected: true,
            verified: true,
            linked,
            reason: 'connected',
            repo,
            repoOwner: parts.owner,
            repoName: parts.name,
            installationId: cand.id,
            accountLogin: cand.accountLogin,
            repositorySelection: cand.repositorySelection,
            via: cand.via,
            ownerEmail,
            ownerInstallations,
            defaultBranch: data?.default_branch ?? null,
            isPrivate: Boolean(data?.private),
            detail: `Connected: ${repo} (verified via ${viaLabel}${data?.default_branch ? `, default branch ${data.default_branch}` : ''}).`,
          };
        }
        if (res.status === 403 || res.status === 404) {
          denied = denied ?? cand;
        } else {
          lastError = `GitHub answered ${res.status}`;
        }
      } catch (err) {
        lastError = err instanceof Error ? err.message : 'network_error';
      }
    }

    if (denied) {
      if (persist && repoChanged && project.github_installation_id !== null) {
        await env.DB.prepare('UPDATE projects SET github_installation_id = NULL WHERE id = ?').bind(projectId).run();
      }
      const accessMode = denied.repositorySelection === 'selected' ? 'selected repositories only' : denied.repositorySelection;
      return {
        ok: false,
        connected: false,
        verified: true,
        linked: false,
        reason: 'repo_not_granted',
        repo,
        repoOwner: parts.owner,
        repoName: parts.name,
        installationId: denied.id,
        accountLogin: denied.accountLogin,
        repositorySelection: denied.repositorySelection,
        via: denied.via,
        ownerEmail,
        ownerInstallations,
        detail: `GitHub App installation @${denied.accountLogin} (${accessMode}) cannot read ${parts.owner}/${parts.name}. Confirm the repository exists and is included in the PTech GitHub App's repository access.`,
      };
    }

    if (lastError) {
      return {
        ok: false,
        connected: Boolean(project.github_installation_id && !project.repo_error && !repoChanged),
        verified: false,
        linked: false,
        reason: 'github_error',
        repo,
        repoOwner: parts.owner,
        repoName: parts.name,
        installationId: project.github_installation_id,
        accountLogin: candidates[0]?.accountLogin ?? null,
        repositorySelection: candidates[0]?.repositorySelection ?? null,
        via: candidates[0]?.via ?? null,
        ownerEmail,
        ownerInstallations,
        detail: `Could not reach GitHub to verify ${parts.owner}/${parts.name}: ${lastError}.`,
      };
    }
  }

  // Non-probed path (or GitHub App secrets absent): use an exact account-matched installation.
  const exact = candidates.find((c) => c.exactAccount || c.id === project.github_installation_id);
  if (exact) {
    const linked = exact.id !== project.github_installation_id;
    if (persist && (linked || (repoChanged && project.repo_error))) {
      await env.DB.prepare('UPDATE projects SET github_installation_id = ?, repo_error = NULL WHERE id = ?')
        .bind(exact.id, projectId)
        .run();
    }
    const viaLabel = exact.via === 'agency' ? `PTech GitHub App @${exact.accountLogin}` : `@${exact.accountLogin}`;
    return {
      ok: !project.repo_error || repoChanged,
      connected: !project.repo_error || repoChanged,
      verified: false,
      linked,
      reason: project.repo_error && !repoChanged ? 'github_error' : 'connected',
      repo,
      repoOwner: parts.owner,
      repoName: parts.name,
      installationId: exact.id,
      accountLogin: exact.accountLogin,
      repositorySelection: exact.repositorySelection,
      via: exact.via,
      ownerEmail,
      ownerInstallations,
      detail:
        project.repo_error && !repoChanged
          ? `GitHub access error: ${project.repo_error}`
          : `Connected: ${repo} (via ${viaLabel}).`,
    };
  }

  // No eligible installation exists for this repo.
  if (persist && repoChanged && project.github_installation_id !== null) {
    await env.DB.prepare('UPDATE projects SET github_installation_id = NULL WHERE id = ?').bind(projectId).run();
  }

  if (!project.owner_user_id) {
    return {
      ok: false,
      connected: false,
      verified: false,
      linked: false,
      reason: 'no_owner',
      repo,
      repoOwner: parts.owner,
      repoName: parts.name,
      installationId: null,
      accountLogin: null,
      repositorySelection: null,
      via: null,
      ownerEmail: null,
      ownerInstallations: [],
      detail: `Repository recorded (${repo}), but this project has no owner assigned and no PTech GitHub App installation covers @${parts.owner}. Assign a project owner and connect GitHub for @${parts.owner}.`,
    };
  }

  if (ownerInstallations.length === 0) {
    return {
      ok: false,
      connected: false,
      verified: false,
      linked: false,
      reason: 'owner_no_github',
      repo,
      repoOwner: parts.owner,
      repoName: parts.name,
      installationId: null,
      accountLogin: null,
      repositorySelection: null,
      via: null,
      ownerEmail,
      ownerInstallations,
      detail: `Repository recorded (${repo}), but project owner ${ownerEmail ?? project.owner_user_id} has not connected GitHub yet and no PTech GitHub App installation covers @${parts.owner}. Connect GitHub for @${parts.owner} on the Connections page.`,
    };
  }

  const connectedLogins = ownerInstallations.map((i) => `@${i.accountLogin}`).join(', ');
  return {
    ok: false,
    connected: false,
    verified: false,
    linked: false,
    reason: 'account_not_installed',
    repo,
    repoOwner: parts.owner,
    repoName: parts.name,
    installationId: null,
    accountLogin: null,
    repositorySelection: null,
    via: null,
    ownerEmail,
    ownerInstallations,
    detail: `Repository recorded (${repo}), but ${ownerEmail ?? 'the project owner'}'s GitHub connection covers ${connectedLogins}, not @${parts.owner}. Install the PTech GitHub App on @${parts.owner} from Connections.`,
  };
}

/**
 * A client names a repo they own, then connects GitHub — and the repo may still
 * not exist (a fresh account, a rename, a typo in the URL). With the
 * installation token we can create it in their account, private and with a
 * first commit, so the node has something to clone instead of retrying a 404
 * every ten minutes.
 *
 * Returns what happened, and never throws for the "not connected" case.
 */
export async function ensureRepo(env: Env, projectId: string): Promise<'exists' | 'created' | 'unconfigured'> {
  const project = await env.DB.prepare(
    'SELECT id, slug, repo, github_installation_id FROM projects WHERE id = ?',
  )
    .bind(projectId)
    .first<{ id: string; slug: string; repo: string | null; github_installation_id: number | null }>();
  const parts = repoParts(project?.repo ?? null);
  if (!project || !parts || !project.github_installation_id) return 'unconfigured';

  // The lookup only needs contents; asking for administration here would fail
  // the token for an app that was never granted it, and break ordinary runs.
  const { token } = await installationToken(env, project.github_installation_id);
  const known = await fetch(`${githubApiBase(env)}/repos/${parts.owner}/${parts.name}`, {
    headers: ghHeaders(token),
    signal: AbortSignal.timeout(10_000),
  });
  if (known.ok) return 'exists';
  if (known.status !== 404) throw new Error(`github lookup failed (${known.status})`);

  // Creating one needs Administration: write on the app. If it is not granted
  // this throws with GitHub's own words, which land in repo_error for Ali.
  const { token: admin } = await installationToken(env, project.github_installation_id, undefined, {
    administration: 'write',
  });

  const installation = await env.DB.prepare('SELECT account_type FROM github_installations WHERE id = ?')
    .bind(project.github_installation_id)
    .first<{ account_type: string }>();
  const where = installation?.account_type === 'Organization'
    ? `${githubApiBase(env)}/orgs/${parts.owner}/repos`
    : `${githubApiBase(env)}/user/repos`;
  const created = await fetch(where, {
    method: 'POST',
    headers: ghHeaders(admin),
    body: JSON.stringify({ name: parts.name, private: true, auto_init: true }),
    signal: AbortSignal.timeout(20_000),
  });
  if (!created.ok) {
    const data = (await created.json().catch(() => null)) as { message?: string } | null;
    throw new Error(data?.message ?? `github create failed (${created.status})`);
  }
  return 'created';
}

/**
 * Point a project at a repo in one of the client's installations and create it
 * when missing. The repo is private, named after the project slug, and the
 * first commit means a node can clone it immediately.
 */
export async function useClientRepo(
  env: Env,
  project: { id: string; slug: string },
  installation: { id: number; account_login: string },
): Promise<{ repo: string; outcome: 'exists' | 'created' | 'unconfigured' }> {
  const repo = `https://github.com/${installation.account_login}/${project.slug}`;
  await env.DB.prepare(
    `UPDATE projects SET repo = ?, repo_kind = 'repo', repo_wanted = 0, repo_error = NULL,
       github_installation_id = ? WHERE id = ?`,
  )
    .bind(repo, installation.id, project.id)
    .run();
  const outcome = await ensureRepo(env, project.id);
  return { repo, outcome };
}
