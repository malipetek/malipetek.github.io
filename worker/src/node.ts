/*
 * Fleet node API — the machine-to-machine side of the work queue.
 *
 *   GET  /node/projects             the portal's project slugs, so a node can say
 *                                   which ones it has no folder for — plus the
 *                                   repo to clone and the ref to start from,
 *                                   when the portal knows them.
 *   POST /node/projects/:slug/repo  { repo } → fill a project's blank repo from a
 *                                   node's local folder, so other nodes can clone.
 *   POST /node/heartbeat            { node, running: [runId] } → upsert the node,
 *                                   renew its leases; answers { draining, cancel }.
 *   POST /node/runs/renew          { nodeId, running } → renew those leases only;
 *                                   answers { cancel }. The node's lease timer.
 *   POST /node/claim                { nodeId } → lease the best eligible approved
 *                                   item (queue.ts), or { ticket: null, reason }.
 *   POST /node/sites/:slug/repo     { repo } → a node created this site's source
 *                                   repo; fills the project's blank repo so
 *                                   other nodes can clone it, and moves the
 *                                   site on.
 *   POST /node/sites/:slug/deploys  { files: [{path, sha256, size, type?}] } →
 *                                   opens a deploy; answers which blob hashes
 *                                   the store still lacks.
 *   PUT  /node/sites/:slug/deploys/:id/files/:sha   raw bytes of one blob.
 *   POST /node/sites/:slug/deploys/:id/finish  { ticketId?, commitSha? } → all
 *                                   blobs present → preview points at it.
 *   GET  /node/runs/:runId/credentials?nodeId=…
 *                                   the run's client integration secrets —
 *                                   only the fields the project's solutions
 *                                   use and the client stored, decrypted with
 *                                   openProjectSecret. Only while the run is
 *                                   the calling node's and still running; every
 *                                   successful fetch is written to
 *                                   credential_access. The deploy target's
 *                                   Cloudflare credential is the project
 *                                   owner's OAuth grant; without one the run
 *                                   gets none and the answer's `cloudflare`
 *                                   field says why.
 *   POST /node/runs/:runId/result   { ok, summary, branch?, diffStat?, diff?,
 *                                   costUsd?, executor?, model? } → private
 *                                   run note, status → review, Ali gets an email.
 *                                   `commit`, `sharedTo` ('origin' | 'bundle') and
 *                                   `sharedRef` say where the next run, on any
 *                                   node, picks the work up.
 *   PUT  /node/runs/:runId/bundle   raw git bundle of the run's commits, for a repo
 *                                   the node cannot push to. Stored in R2.
 *   GET  /node/runs/:runId/bundle   that bundle, for a node holding a run on the
 *                                   same ticket.
 *   PUT  /node/runs/:runId/session  the run's Harness session log (jsonl, zstd),
 *                                   stored in R2; the result's `sessionLog: true`
 *                                   is only kept when it is there. `sessionId` and
 *                                   `sessionDir` name the session.
 *
 * Auth is a single shared secret (RUNNER_TOKEN, a Worker secret) held by each
 * node. A node can never approve: claim only matches status = 'approved', which
 * only the admin role can set (portal.ts).
 */
import { Hono } from 'hono';
import { type HonoEnv } from './shared.ts';
import { hasVaultKey } from './vault.ts';
import { evaluateGrants, resolvePrincipalGrants } from './grants.ts';
import { invokeConnectorOperation } from './connectors.ts';
import {
  assertNodeIdentity,
  assertProjectAccess,
  assertRunAccess,
  authenticateNode,
  filterProjectsForAuth,
  mintRunToken,
  revokeRunTokens,
  type NodeAuth,
} from './nodeAuth.ts';
import { mailAli, notifyRunFinished, replyAddress, siteUrl } from './portal.ts';
import { finishRun, normalizeReport, sessionKey } from './runs.ts';
import { completeFirstPreview } from './firstPreview.ts';
import { claimForNode, cleanNodeReport, heartbeat, renewRuns } from './queue.ts';
import { finishNodeCommand } from './maintenance.ts';
import { finishContentCycle } from './content.ts';
import { finishGuideCycle, finishSeoCycle } from './seo.ts';
import { createDeploy, finishDeploy, reportSiteRepo } from './sites.ts';
import { uploadDeployBlob, DEPLOY_LIMITS } from './sites.ts';
import { cleanRepo, parseBrief } from './setup.ts';
import { INTEGRATION_CATALOG, integrationsFor, parseSolutions } from './solutions.ts';
import { openProjectSecret } from './projectAccess.ts';
import { deployTargetEnv, readDeployTarget } from './hosting.ts';
import { cloudflareAccess, connectionForAccount } from './cfaccess.ts';

/** A node creating a repo holds the job this long before another may take it. */
const REPO_CLAIM_SECONDS = 15 * 60;
import { checkUploads, fileResponse, fileType, storeFiles, VIEWABLE } from './files.ts';
import { now } from './shared.ts';
import { appendSteps, cleanSteps } from './steps.ts';
import { saveScreenshots } from './screenshots.ts';

export const node = new Hono<HonoEnv & { Variables: { nodeAuth: NodeAuth } }>();

/**
 * Authenticate every /node/* route — registered BEFORE all handlers (including
 * /node/probe) so Hono never lets an unauthenticated request reach a route.
 */
node.use('/node/*', async (c, next) => {
  const header = c.req.header('authorization') ?? '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : '';
  const auth = await authenticateNode(c.env, token);
  if (!auth) return c.json({ error: 'unauthorized' }, 401);
  c.set('nodeAuth', auth);
  return next();
});

/** Project rows are looked up before mutation so a scoped node token cannot write across tenants. */
async function projectAccessForSlug(env: HonoEnv['Bindings'], auth: NodeAuth, slug: string): Promise<boolean> {
  const row = await env.DB.prepare('SELECT id FROM projects WHERE slug = ?').bind(slug).first<{ id: string }>();
  return !row || assertProjectAccess(auth, row.id);
}

/** Site routes authorize against the project the site belongs to. Missing sites keep their old not_found path. */
async function siteAccessForSlug(env: HonoEnv['Bindings'], auth: NodeAuth, slug: string): Promise<boolean> {
  const row = await env.DB.prepare('SELECT project_id FROM sites WHERE slug = ?').bind(slug).first<{ project_id: string }>();
  return !row || assertProjectAccess(auth, row.project_id);
}

/** A run's tenant scope comes from its ticket's project; project-less rows keep the legacy behavior. */
async function runProjectAccess(env: HonoEnv['Bindings'], auth: NodeAuth, runId: number): Promise<boolean> {
  const row = await env.DB.prepare(
    `SELECT t.project_id FROM ticket_runs r JOIN tickets t ON t.id = r.ticket_id WHERE r.id = ?`,
  )
    .bind(runId)
    .first<{ project_id: string | null }>();
  return !row?.project_id || assertProjectAccess(auth, row.project_id);
}

/**
 * A node runs outside Cloudflare, so its fetch of the public site, API and
 * OAuth callbacks is a real request. It posts what it saw; the health cron
 * reads the freshest answer. The Worker itself cannot probe its own zone.
 */
node.post('/node/probe', async (c) => {
  const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body) return c.json({ error: 'bad_probe' }, 400);
  const answer = (key: string) => {
    const value = body[key];
    if (!value || typeof value !== 'object') return undefined;
    const row = value as { status?: unknown; body?: unknown; error?: unknown };
    return {
      ...(typeof row.status === 'number' ? { status: row.status } : {}),
      ...(typeof row.body === 'string' ? { body: row.body.slice(0, 5000) } : {}),
      ...(typeof row.error === 'string' ? { error: row.error.slice(0, 500) } : {}),
    };
  };
  await c.env.RATE_LIMIT.put(
    'health:probe',
    JSON.stringify({
      at: now(),
      site: answer('site'),
      api: answer('api'),
      github: answer('github'),
      cloudflare: answer('cloudflare'),
    }),
    { expirationTtl: 900 },
  );
  return c.json({ ok: true });
});

/**
 * The portal's project slugs. Repo paths are deliberately never stored in the
 * Worker, so this is how a node learns which projects it should look for.
 */
node.get('/node/projects', async (c) => {
  const { results } = await c.env.DB.prepare(
    `SELECT p.id, p.slug, p.name, p.kind, p.brief, p.repo, p.github_installation_id, p.repo_wanted, p.repo_error,
            s.state AS site_state, s.slug AS site_slug, s.template
       FROM projects p LEFT JOIN sites s ON s.project_id = p.id AND s.is_primary = 1 ORDER BY p.slug`,
  ).all<{
    id: string;
    slug: string;
    name: string;
    kind: string;
    brief: string;
    repo: string | null;
    github_installation_id: number | null;
    repo_wanted: number;
    repo_error: string | null;
    site_state: string | null;
    site_slug: string | null;
    template: string | null;
  }>();
  const visible = filterProjectsForAuth(c.get('nodeAuth'), results ?? []);
  return c.json({
    projects: visible.map((p) => ({
      id: p.id,
      slug: p.slug,
      name: p.name,
      // A node may clone this when it has no folder for the slug. The URL is
      // https or ssh only (setup.ts cleanRepo); the node's own git credentials
      // decide whether it can.
      ...(p.repo ? { repo: p.repo } : {}),
      // The repo is reached through a client's GitHub App installation: clone
      // and push with a token from /node/git-token, not the node's own git.
      ...(p.github_installation_id ? { githubApp: true } : {}),
      // A hosted site's work starts from its preview branch, so a run never
      // overwrites changes that are on the preview but not yet published.
      ...(p.site_state === 'ready' ? { baseRef: 'origin/preview', site: p.site_slug } : {}),
      // An allocating site with no repo yet: a node makes it from the
      // template, pushes main + preview, and reports it back.
      ...(p.site_state === 'allocating' && !p.repo && !p.repo_error
        ? {
            needsRepo: {
              name: p.site_slug,
              site: p.site_slug,
              template: p.template ?? 'site',
              title: p.name,
              about: parseBrief(p.brief).what || '',
            },
          }
        : // Any other project we said we would make a repo for. A "new" one
          // starts from the site template (main + preview), so hosting it later
          // needs nothing more; anything else gets a README from the brief. A
          // client's own GitHub repo is theirs to make.
          !p.site_state && !p.repo && p.repo_wanted && !p.repo_error && !p.github_installation_id
          ? {
              needsRepo: {
                name: p.slug,
                template: p.kind === 'new' ? 'site' : 'blank',
                title: p.name,
                about: parseBrief(p.brief).what || '',
              },
            }
          : {}),
    })),
  });
});

/**
 * Take the job of creating a project's repo, so two nodes never both do. A
 * lease: a node that dies holding it frees it after REPO_CLAIM_SECONDS.
 */
node.post('/node/projects/:slug/repo-claim', async (c) => {
  const body = (await c.req.json().catch(() => null)) as { nodeId?: unknown } | null;
  const nodeId = typeof body?.nodeId === 'string' ? body.nodeId.trim().toLowerCase().slice(0, 64) : '';
  if (!nodeId) return c.json({ error: 'bad_node' }, 400);
  const auth = c.get('nodeAuth');
  if (!assertNodeIdentity(auth, nodeId)) return c.json({ error: 'forbidden' }, 403);
  if (!(await projectAccessForSlug(c.env, auth, c.req.param('slug')))) return c.json({ error: 'forbidden' }, 403);
  const t = now();
  const row = await c.env.DB.prepare(
    `UPDATE projects SET repo_claim_node = ?, repo_claim_at = ?
      WHERE slug = ? AND (repo IS NULL OR repo = '') AND repo_error IS NULL
        AND (repo_claim_at IS NULL OR repo_claim_at < ? OR repo_claim_node = ?)
      RETURNING id`,
  )
    .bind(nodeId, t, c.req.param('slug'), t - REPO_CLAIM_SECONDS, nodeId)
    .first<{ id: string }>();
  return c.json({ ok: Boolean(row) });
});

/**
 * A node could not create the repo for a reason another try will not fix (the
 * name is taken by a repo with history, say). Stops the offer and says why in
 * the admin view; Ali retries or names a repo from there.
 */
/**
 * A node could not clone a project's repo (private, and neither its own git nor
 * the client's GitHub connection reaches it). Kept on the project so the queue
 * and the admin card say why; the next heartbeat from a node holding the folder
 * clears it.
 */
node.post('/node/projects/:slug/clone-failed', async (c) => {
  const body = (await c.req.json().catch(() => null)) as { nodeId?: unknown; error?: unknown } | null;
  const claimedNodeId = typeof body?.nodeId === 'string' ? body.nodeId.trim().slice(0, 64) : '';
  const nodeId = claimedNodeId || 'a node';
  const error = typeof body?.error === 'string' ? body.error.trim().slice(0, 300) : '';
  if (!error) return c.json({ error: 'bad_error' }, 400);
  const auth = c.get('nodeAuth');
  if (claimedNodeId && !assertNodeIdentity(auth, claimedNodeId)) return c.json({ error: 'forbidden' }, 403);
  if (!(await projectAccessForSlug(c.env, auth, c.req.param('slug')))) return c.json({ error: 'forbidden' }, 403);
  await c.env.DB.prepare(`UPDATE projects SET repo_error = ? WHERE slug = ? AND repo IS NOT NULL AND repo <> ''`)
    .bind(`${nodeId}: ${error}`, c.req.param('slug'))
    .run();
  return c.json({ ok: true });
});

node.post('/node/projects/:slug/repo-failed', async (c) => {
  const body = (await c.req.json().catch(() => null)) as { nodeId?: unknown; error?: unknown } | null;
  const error = typeof body?.error === 'string' ? body.error.trim().slice(0, 500) : '';
  if (!error) return c.json({ error: 'bad_error' }, 400);
  const nodeId = typeof body?.nodeId === 'string' ? body.nodeId.trim().toLowerCase().slice(0, 64) : '';
  const auth = c.get('nodeAuth');
  if (nodeId && !assertNodeIdentity(auth, nodeId)) return c.json({ error: 'forbidden' }, 403);
  if (!(await projectAccessForSlug(c.env, auth, c.req.param('slug')))) return c.json({ error: 'forbidden' }, 403);
  await c.env.DB.prepare(
    `UPDATE projects SET repo_error = ?, repo_claim_node = NULL, repo_claim_at = NULL
      WHERE slug = ? AND (repo IS NULL OR repo = '')`,
  )
    .bind(error, c.req.param('slug'))
    .run();
  return c.json({ ok: true });
});

/**
 * A node that holds a folder for a project tells the portal where that folder's
 * origin lives, so every other node can clone it. Fills a blank repo only: a
 * repo the client or Ali named is never overwritten.
 */
node.post('/node/projects/:slug/repo', async (c) => {
  if (!(await projectAccessForSlug(c.env, c.get('nodeAuth'), c.req.param('slug')))) return c.json({ error: 'forbidden' }, 403);
  const body = (await c.req.json().catch(() => null)) as { repo?: unknown } | null;
  const repo = cleanRepo(body?.repo);
  if (!repo || /^https:\/\/[^/]*@/i.test(repo)) return c.json({ error: 'bad_repo' }, 400);
  const row = await c.env.DB.prepare(
    `UPDATE projects SET repo = ?, repo_kind = 'repo', repo_wanted = 0, repo_error = NULL,
         repo_claim_node = NULL, repo_claim_at = NULL
      WHERE slug = ? AND (repo IS NULL OR repo = '') RETURNING id`,
  )
    .bind(repo, c.req.param('slug'))
    .first<{ id: string }>();
  return c.json({ ok: true, updated: Boolean(row) });
});

/**
 * A node made a site's source repo (the Worker has no git credentials) and
 * pushed main + preview. Fills the project's blank repo and moves the site on.
 */
node.post('/node/sites/:slug/repo', async (c) => {
  if (!(await siteAccessForSlug(c.env, c.get('nodeAuth'), c.req.param('slug')))) return c.json({ error: 'forbidden' }, 403);
  const body = (await c.req.json().catch(() => null)) as { repo?: unknown } | null;
  const repo = cleanRepo(body?.repo);
  if (!repo || /^https:\/\/[^/]*@/i.test(repo)) return c.json({ error: 'bad_repo' }, 400);
  const out = await reportSiteRepo(c.env, c.req.param('slug'), repo);
  if ('code' in out) return c.json({ error: out.code }, 404);
  return c.json({ ok: true, state: out.state });
});

/* —— deploys: a node's built site output, content-addressed —— */

node.post('/node/sites/:slug/deploys', async (c) => {
  if (!(await siteAccessForSlug(c.env, c.get('nodeAuth'), c.req.param('slug')))) return c.json({ error: 'forbidden' }, 403);
  const body = (await c.req.json().catch(() => null)) as
    | { files?: unknown; source?: unknown; siteConfig?: unknown }
    | null;
  const out = await createDeploy(c.env, c.req.param('slug'), body?.files, body?.source, body?.siteConfig);
  if ('error' in out) return c.json({ error: out.error }, out.error === 'not_found' ? 404 : out.error === 'sites_unavailable' ? 503 : 400);
  return c.json({ deployId: out.deployId, needed: out.needed }, 201);
});

node.put('/node/sites/:slug/deploys/:id/files/:sha', async (c) => {
  if (!(await siteAccessForSlug(c.env, c.get('nodeAuth'), c.req.param('slug')))) return c.json({ error: 'forbidden' }, 403);
  const size = Number(c.req.header('content-length') ?? NaN);
  if (!Number.isFinite(size) || size <= 0) return c.json({ error: 'length_required' }, 411);
  if (size > DEPLOY_LIMITS.fileBytes) return c.json({ error: 'too_large' }, 413);
  const body = await c.req.arrayBuffer();
  const out = await uploadDeployBlob(c.env, c.req.param('slug'), c.req.param('id'), c.req.param('sha'), body);
  if ('error' in out) return c.json({ error: out.error }, out.error === 'not_found' ? 404 : 400);
  return c.json({ ok: true });
});

node.post('/node/sites/:slug/deploys/:id/finish', async (c) => {
  if (!(await siteAccessForSlug(c.env, c.get('nodeAuth'), c.req.param('slug')))) return c.json({ error: 'forbidden' }, 403);
  const body = (await c.req.json().catch(() => null)) as { ticketId?: unknown; commitSha?: unknown; nodeId?: unknown } | null;
  const ticketId = Number(body?.ticketId);
  const nodeId = typeof body?.nodeId === 'string' ? body.nodeId.trim().toLowerCase() : '';
  // A deploy tied to a request must come from the node that holds its run.
  if (Number.isInteger(ticketId) && ticketId > 0) {
    const auth = c.get('nodeAuth');
    if (!assertNodeIdentity(auth, nodeId)) return c.json({ error: 'forbidden' }, 403);
    const holds = await c.env.DB.prepare(
      `SELECT r.id, t.project_id FROM ticket_runs r JOIN tickets t ON t.id = r.ticket_id
        WHERE r.ticket_id = ? AND r.node_id = ? AND r.status = 'running'`,
    )
      .bind(ticketId, nodeId)
      .first<{ id: number; project_id: string | null }>();
    if (!holds) return c.json({ error: 'not_holding' }, 403);
    if (!assertRunAccess(auth, holds.id, nodeId)) return c.json({ error: 'forbidden' }, 403);
    if (holds.project_id && !assertProjectAccess(auth, holds.project_id)) return c.json({ error: 'forbidden' }, 403);
  }
  const commitSha = typeof body?.commitSha === 'string' && /^[0-9a-f]{40}$/i.test(body.commitSha) ? body.commitSha : undefined;
  const out = await finishDeploy(
    c.env,
    c.req.param('slug'),
    c.req.param('id'),
    {
      ticketId: Number.isInteger(ticketId) && ticketId > 0 ? ticketId : undefined,
      commitSha,
    },
    (work) => c.executionCtx.waitUntil(work),
  );
  if ('error' in out) return c.json({ error: out.error }, out.error === 'not_found' ? 404 : 409);
  if (out.deployId && Number.isInteger(ticketId) && ticketId > 0) {
    await c.env.DB.prepare(`INSERT INTO ticket_messages (ticket_id, author, body, internal, created_at) VALUES (?, 'system', ?, 0, ?)`)
      .bind(ticketId, `The preview has this change: ${out.previewUrl}. Nothing is live until it is published.`, now())
      .run();
  }
  return c.json({ ok: true, deployId: out.deployId, previewUrl: out.previewUrl });
});

/** How a rebuild the admin asked for went. A good one already moved the preview (finish). */
node.post('/node/sites/:slug/rebuilt', async (c) => {
  if (!(await siteAccessForSlug(c.env, c.get('nodeAuth'), c.req.param('slug')))) return c.json({ error: 'forbidden' }, 403);
  const body = (await c.req.json().catch(() => null)) as { ok?: unknown; error?: unknown } | null;
  const error = body?.ok === true ? null : typeof body?.error === 'string' ? body.error.slice(0, 500) : 'failed';
  await c.env.DB.prepare('UPDATE sites SET rebuild_error = ?, updated_at = ? WHERE slug = ?').bind(error, now(), c.req.param('slug')).run();
  return c.json({ ok: true });
});

node.post('/node/heartbeat', async (c) => {
  const body = (await c.req.json().catch(() => null)) as { node?: unknown; running?: unknown } | null;
  const report = cleanNodeReport(body?.node);
  if (!report) return c.json({ error: 'bad_node' }, 400);
  if (!assertNodeIdentity(c.get('nodeAuth'), report.id)) return c.json({ error: 'forbidden' }, 403);
  const running = Array.isArray(body?.running) ? body.running.filter((id): id is number => typeof id === 'number') : [];
  const auth = c.get('nodeAuth');
  return c.json(await heartbeat(c.env, report, running, auth.kind === 'node' ? auth.allowedProjectIds : null));
});

/**
 * Keep a node's runs alive between heartbeats. The node calls this on its own
 * short timer, apart from its main loop, so a slow heartbeat or project sync
 * never lets a working run's lease lapse. Answers which runs to stop.
 */
node.post('/node/runs/renew', async (c) => {
  const body = (await c.req.json().catch(() => null)) as { nodeId?: unknown; running?: unknown } | null;
  const nodeId = typeof body?.nodeId === 'string' ? body.nodeId.trim().toLowerCase() : '';
  if (!nodeId) return c.json({ error: 'bad_node' }, 400);
  const auth = c.get('nodeAuth');
  if (!assertNodeIdentity(auth, nodeId)) return c.json({ error: 'forbidden' }, 403);
  const running = Array.isArray(body?.running) ? body.running.filter((id): id is number => typeof id === 'number') : [];
  return c.json({ cancel: await renewRuns(c.env, nodeId, running, auth.kind === 'node' ? auth.allowedProjectIds : null) });
});

/** A node answers a maintenance command it was given in the heartbeat. */
node.post('/node/commands/:id', async (c) => {
  const id = Number(c.req.param('id'));
  const body = (await c.req.json().catch(() => null)) as { nodeId?: unknown; ok?: unknown; output?: unknown } | null;
  const nodeId = typeof body?.nodeId === 'string' ? body.nodeId.trim().toLowerCase() : '';
  if (!Number.isInteger(id) || id <= 0 || !nodeId) return c.json({ error: 'not_found' }, 404);
  const auth = c.get('nodeAuth');
  if (!assertNodeIdentity(auth, nodeId) || (auth.kind === 'node' && auth.allowedProjectIds !== null)) return c.json({ error: 'forbidden' }, 403);
  const done = await finishNodeCommand(c.env, nodeId, id, body?.ok === true, typeof body?.output === 'string' ? body.output : '');
  return done ? c.json({ ok: true }) : c.json({ error: 'not_found' }, 404);
});

node.post('/node/claim', async (c) => {
  const auth = c.get('nodeAuth');
  if (auth.kind === 'run') return c.json({ error: 'forbidden' }, 403);
  const body = (await c.req.json().catch(() => null)) as { nodeId?: unknown } | null;
  const nodeId = typeof body?.nodeId === 'string' ? body.nodeId.trim().toLowerCase() : '';
  if (!nodeId) return c.json({ error: 'bad_node' }, 400);
  if (!assertNodeIdentity(auth, nodeId)) return c.json({ error: 'forbidden' }, 403);
  const { claim, reason } = await claimForNode(c.env, nodeId, auth.kind === 'node' ? auth.allowedProjectIds : null);
  if (!claim) {
    if (reason === 'project_scope_excluded') return c.json({ error: 'forbidden' }, 403);
    return c.json({ ticket: null, reason });
  }
  // A hosted site gets a build + preview deploy after the run; `site` names it.
  const slug = (claim as { ticket?: { slug?: string | null } }).ticket?.slug;
  const project = slug
    ? await c.env.DB.prepare(
        `SELECT p.id, s.slug AS site_slug FROM projects p LEFT JOIN sites s ON s.project_id = p.id AND s.state = 'ready' WHERE p.slug = ?`,
      )
        .bind(slug)
        .first<{ id: string; site_slug: string | null }>()
    : null;
  const minted = await mintRunToken(c.env, { runId: claim.runId, nodeId, projectId: project?.id ?? null });
  return c.json({ ...claim, site: project?.site_slug ?? null, runToken: minted.token, runExpiresAt: minted.expiresAt });
});

/**
 * The pending change a client's agent sent on this ticket: the files plus the
 * site they build into. A node fetches this to apply the change in its worktree.
 */
node.get('/node/builds/:ticketId', async (c) => {
  const ticketId = Number(c.req.param('ticketId'));
  if (!Number.isInteger(ticketId) || ticketId <= 0 || !c.env.FILES) return c.json({ error: 'not_found' }, 404);
  const ticket = await c.env.DB.prepare(
    `SELECT t.id, t.title, p.id AS project_id, p.slug, s.slug AS site
       FROM tickets t JOIN projects p ON p.id = t.project_id
       JOIN sites s ON s.project_id = p.id AND s.state = 'ready'
      WHERE t.id = ? AND t.build_requested_at IS NOT NULL`,
  )
    .bind(ticketId)
    .first<{ id: number; title: string; project_id: string; slug: string; site: string }>();
  if (!ticket) return c.json({ error: 'not_found' }, 404);
  if (!assertProjectAccess(c.get('nodeAuth'), ticket.project_id)) return c.json({ error: 'forbidden' }, 403);
  const object = await c.env.FILES.get(`changes/${ticketId}.json`);
  if (!object) return c.json({ error: 'no_change' }, 404);
  const change = (await object.json().catch(() => null)) as { files?: { path: string; content: string }[] } | null;
  if (!change?.files?.length) return c.json({ error: 'no_change' }, 404);
  return c.json({
    ticketId,
    title: ticket.title,
    slug: ticket.slug,
    site: ticket.site,
    shared: `malipetek/ticket-${ticketId}`,
    files: change.files,
  });
});

/**
 * The outcome of a build a client's agent asked for: the flag clears, and the
 * ticket says what happened — the preview link on success, the reason on
 * failure (private, for Ali).
 */
node.post('/node/builds/:ticketId/result', async (c) => {
  const ticketId = Number(c.req.param('ticketId'));
  const body = (await c.req.json().catch(() => null)) as
    | { ok?: unknown; error?: unknown; previewUrl?: unknown; nodeId?: unknown }
    | null;
  const nodeId = typeof body?.nodeId === 'string' ? body.nodeId.trim().toLowerCase() : '';
  const ok = body?.ok === true;
  const previewUrl = typeof body?.previewUrl === 'string' && /^https:\/\/[^\s]+$/.test(body.previewUrl) ? body.previewUrl : '';
  const reason = typeof body?.error === 'string' ? body.error.slice(0, 500) : 'unknown error';
  if (!Number.isInteger(ticketId) || ticketId <= 0 || !nodeId) return c.json({ error: 'not_found' }, 404);
  const auth = c.get('nodeAuth');
  if (!assertNodeIdentity(auth, nodeId)) return c.json({ error: 'forbidden' }, 403);
  const buildTicket = await c.env.DB.prepare('SELECT project_id FROM tickets WHERE id = ?')
    .bind(ticketId)
    .first<{ project_id: string | null }>();
  if (buildTicket?.project_id && !assertProjectAccess(auth, buildTicket.project_id)) return c.json({ error: 'forbidden' }, 403);
  const t = now();
  const statements = [
    c.env.DB.prepare('UPDATE tickets SET build_requested_at = NULL, updated_at = ? WHERE id = ?').bind(t, ticketId),
  ];
  if (ok) {
    statements.push(
      // A change the client's assistant made on its own waits for the client's
      // review decision (portal /changes/:id/finish), not for Ali.
      c.env.DB.prepare(
        `UPDATE tickets SET status = 'review' WHERE id = ? AND status IN ('approved', 'in_progress') AND source <> 'assistant'`,
      ).bind(ticketId),
      c.env.DB.prepare(`INSERT INTO ticket_messages (ticket_id, author, body, internal, created_at) VALUES (?, 'system', ?, 0, ?)`).bind(
        ticketId,
        `The preview has this change${previewUrl ? `: ${previewUrl}` : ''}. Nothing is live until it is published.`,
        t,
      ),
    );
  } else {
    statements.push(
      c.env.DB.prepare(`INSERT INTO ticket_messages (ticket_id, author, body, internal, created_at) VALUES (?, 'system', ?, 1, ?)`).bind(
        ticketId,
        `The build the client's agent asked for failed on ${nodeId}: ${reason}`,
        t,
      ),
    );
  }
  if (ok) {
    statements.push(
      c.env.DB.prepare(`UPDATE tickets SET preview_built_at = ? WHERE id = ? AND source = 'assistant'`).bind(t, ticketId),
    );
  }
  await c.env.DB.batch(statements);
  if (ok) c.executionCtx.waitUntil(mailAliOfAssistantChange(c.env, ticketId, previewUrl));
  return c.json({ ok: true });
});

/**
 * A change the client's own assistant made is on the preview: Ali hears who
 * made it, for whom, and which files, whether or not they ask for a review.
 */
async function mailAliOfAssistantChange(env: HonoEnv['Bindings'], ticketId: number, previewUrl: string) {
  const row = await env.DB.prepare(
    `SELECT t.title, t.assistant_app, u.email, p.name AS project
       FROM tickets t JOIN users u ON u.id = t.user_id LEFT JOIN projects p ON p.id = t.project_id
      WHERE t.id = ? AND t.source = 'assistant'`,
  )
    .bind(ticketId)
    .first<{ title: string; assistant_app: string | null; email: string; project: string | null }>();
  if (!row) return;
  const change = (await (await env.FILES?.get(`changes/${ticketId}.json`))?.json().catch(() => null)) as
    | { files?: { path: string }[] }
    | null;
  const paths = (change?.files ?? []).map((f) => `  ${f.path}`);
  const app = row.assistant_app ?? 'Their assistant';
  await mailAli(env, {
    subject: `[#${ticketId}] ${app} changed ${row.project ?? 'a site'} for ${row.email}: ${row.title}`,
    text: [
      `${app} made this change for ${row.email} on their own subscription, and it is on the preview${previewUrl ? `: ${previewUrl}` : '.'}`,
      '',
      ...(paths.length ? ['Files:', ...paths, ''] : []),
      'They decide next whether to send it to you for review. You will get another email either way, and one when it is published.',
      '',
      `Open: ${siteUrl(env)}/portal/admin#ticket=${ticketId}`,
    ].join('\n'),
    replyTo: await replyAddress(env, ticketId, 'a'),
  });
}

/**
 * The outcome of a land the admin asked for: record where it went, or why it
 * did not, and leave a private note so the ticket says what happened.
 */
node.post('/node/land/:ticketId/result', async (c) => {
  const id = Number(c.req.param('ticketId'));
  if (!Number.isInteger(id) || id <= 0) return c.json({ error: 'not_found' }, 404);
  const landTicket = await c.env.DB.prepare('SELECT project_id, land_requested_at FROM tickets WHERE id = ?')
    .bind(id)
    .first<{ project_id: string | null; land_requested_at: number | null }>();
  if (!landTicket) return c.json({ error: 'not_found' }, 404);
  if (landTicket.project_id && !assertProjectAccess(c.get('nodeAuth'), landTicket.project_id)) return c.json({ error: 'forbidden' }, 403);
  // A result is only meaningful while a land was asked for; without one a late,
  // duplicate or forged report must not move anything.
  if (landTicket.land_requested_at === null) return c.json({ error: 'no_land_request' }, 409);
  const body = (await c.req.json().catch(() => null)) as
    | { ok?: unknown; ref?: unknown; sha?: unknown; error?: unknown }
    | null;
  const ok = body?.ok === true;
  const ref = typeof body?.ref === 'string' ? body.ref.slice(0, 100) : '';
  const sha = typeof body?.sha === 'string' && /^[0-9a-f]{40}$/.test(body.sha) ? body.sha : '';
  const reason = typeof body?.error === 'string' ? body.error.slice(0, 500) : 'unknown error';
  const note = ok ? `Landed on ${ref} (${sha.slice(0, 8)}).` : `Could not land: ${reason}`;
  const t = now();
  await c.env.DB.batch([
    /* An auto-deliver ticket was closed by its review's ship verdict, so a
     * failed land must not leave it silently done: it goes back to review for
     * a person and its frozen bill unfreezes, as a send-back does. Guarded on
     * still being done with the request pending — if the owner moved it
     * meanwhile, that decision stands. This runs before the clear below so the
     * pending-request check still sees it. */
    ...(ok
      ? []
      : [
          c.env.DB.prepare(
            `UPDATE tickets SET status = 'review', price_cents = NULL, updated_at = ?
              WHERE id = ? AND status = 'done' AND auto_deliver = 1 AND land_requested_at IS NOT NULL`,
          ).bind(t, id),
        ]),
    c.env.DB.prepare(
      `UPDATE tickets SET land_requested_at = NULL, landed_ref = ?, landed_sha = ?, updated_at = ? WHERE id = ?`,
    ).bind(ok ? ref : null, ok ? sha : null, t, id),
    c.env.DB.prepare(
      `INSERT INTO ticket_messages (ticket_id, author, body, internal, created_at) VALUES (?, 'system', ?, 1, ?)`,
    ).bind(id, note, t),
  ]);
  return c.json({ ok: true });
});

/**
 * A node that is shutting down hands its run back: the item returns to the
 * queue at once, and the run does not count as an attempt.
 */
node.post('/node/runs/:runId/release', async (c) => {
  const runId = Number(c.req.param('runId'));
  const body = (await c.req.json().catch(() => null)) as { nodeId?: unknown } | null;
  const nodeId = typeof body?.nodeId === 'string' ? body.nodeId.trim().toLowerCase() : '';
  if (!Number.isInteger(runId) || runId <= 0 || !nodeId) return c.json({ error: 'not_found' }, 404);
  if (!assertRunAccess(c.get('nodeAuth'), runId, nodeId)) return c.json({ error: 'forbidden' }, 403);
  if (!(await runProjectAccess(c.env, c.get('nodeAuth'), runId))) return c.json({ error: 'forbidden' }, 403);
  const t = now();
  const run = await c.env.DB.prepare(
    `UPDATE ticket_runs SET status = 'failed', released = 1, finished_at = ?,
            summary = 'Handed back: ' || node_id || ' was restarting. Not counted as an attempt.'
      WHERE id = ? AND node_id = ? AND status = 'running' RETURNING ticket_id`,
  )
    .bind(t, runId, nodeId)
    .first<{ ticket_id: number }>();
  if (!run) return c.json({ error: 'not_running' }, 409);
  await revokeRunTokens(c.env, runId);
  await c.env.DB.batch([
    c.env.DB.prepare(`UPDATE tickets SET status = 'approved', updated_at = ? WHERE id = ? AND status = 'in_progress'`).bind(t, run.ticket_id),
    c.env.DB.prepare(`INSERT INTO ticket_messages (ticket_id, author, body, internal, created_at) VALUES (?, 'system', ?, 1, ?)`).bind(
      run.ticket_id,
      `Run ${runId} on ${nodeId} was interrupted by a node restart. Back in the queue; not counted as an attempt.`,
      t,
    ),
  ]);
  return c.json({ ok: true });
});

/**
 * A run's client integration credentials — the narrow, auditable path a fleet
 * agent has to the client's connected accounts (AWS keys, a Shopify token).
 * Only the node whose run it is, only while that run is still running (a
 * finished run is done with the client's accounts), and only the fields of
 * the integrations the ticket's project uses that the client actually stored.
 * Every successful fetch — including one that finds nothing — is written to
 * `credential_access`, which the admin project view reads back.
 */
node.get('/node/runs/:runId/credentials', async (c) => {
  const runId = Number(c.req.param('runId'));
  const nodeId = (c.req.query('nodeId') ?? '').trim().toLowerCase();
  if (!Number.isInteger(runId) || runId <= 0 || !nodeId) return c.json({ error: 'not_found' }, 404);
  if (!assertRunAccess(c.get('nodeAuth'), runId, nodeId)) return c.json({ error: 'forbidden' }, 403);
  const run = await c.env.DB.prepare('SELECT ticket_id, node_id, status FROM ticket_runs WHERE id = ?')
    .bind(runId)
    .first<{ ticket_id: number; node_id: string | null; status: string }>();
  if (!run) return c.json({ error: 'not_found' }, 404);
  // Same identity as /node/runs/:runId/release: the node names itself, and it
  // must match the run's holder while the run is live.
  if (run.status !== 'running' || run.node_id !== nodeId) return c.json({ error: 'forbidden' }, 403);
  const project = await c.env.DB.prepare('SELECT p.id, p.tenant_id, p.solutions, p.deploy_target, p.owner_user_id FROM tickets t JOIN projects p ON p.id = t.project_id WHERE t.id = ?')
    .bind(run.ticket_id)
    .first<{ id: string; tenant_id: string | null; solutions: string; deploy_target: string | null; owner_user_id: string | null }>();
  // A ticket without a project has no client accounts to hand out.
  if (!project) return c.json({ error: 'not_found' }, 404);
  if (!assertProjectAccess(c.get('nodeAuth'), project.id)) return c.json({ error: 'forbidden' }, 403);

  // B7: When strict credential isolation is enabled, untrusted agent/build runs
  // cannot download raw client secrets unless explicitly granted `node:credentials:read`.
  if (c.env.DENY_UNTRUSTED_NODE_CREDENTIALS === '1') {
    const tenantId = project.tenant_id;
    const runnerGrants = tenantId
      ? [
          ...(await resolvePrincipalGrants(c.env, tenantId, 'runner', nodeId)),
          ...(await resolvePrincipalGrants(c.env, tenantId, 'runner', `run:${runId}`)),
        ]
      : [];
    const allowed = evaluateGrants(runnerGrants, {
      operation: 'node:credentials:read',
      resource: `project:${project.id}`,
    });
    if (!allowed.allowed) {
      return c.json({ error: 'credentials_isolated_for_untrusted_run' }, 403);
    }
  }

  // Only what the project's own solutions ask for, and only what the client
  // actually stored: an integration with no stored field hands out nothing,
  // and a secret of an integration the project does not use is never read.
  const catalog = new Map(INTEGRATION_CATALOG.map((entry) => [entry.id, entry]));
  const wanted = integrationsFor(parseSolutions(project.solutions))
    .map(({ id }) => catalog.get(id))
    .filter((entry): entry is (typeof INTEGRATION_CATALOG)[number] => Boolean(entry));
  const names = [...new Set(wanted.flatMap((entry) => entry.fields.map((field) => field.name)))];
  const rows = names.length
    ? (await c.env.DB.prepare(
        `SELECT name, value_enc FROM project_secrets WHERE project_id = ? AND name IN (${names.map(() => '?').join(', ')})`,
      ).bind(project.id, ...names).all<{ name: string; value_enc: string }>()).results ?? []
    : [];
  if (rows.length && !hasVaultKey(c.env)) return c.json({ error: 'secrets_unavailable' }, 503);
  const stored = new Map(rows.map((row) => [row.name, row.value_enc]));
  const env: Record<string, string> = {};
  const sensitive = new Set<string>();
  const integrations: {
    id: string;
    label: string;
    names: string[];
    fields: { name: string; label: string; secret: boolean; multiline?: boolean }[];
  }[] = [];
  try {
    for (const entry of wanted) {
      const presentFields = entry.fields.filter((field) => stored.has(field.name));
      if (!presentFields.length) continue;
      // A sealed value is bound to its project and name. One row that cannot
      // be opened fails the whole fetch rather than handing out a partial set.
      for (const field of presentFields) {
        env[field.name] = await openProjectSecret(c.env, project.id, field.name, stored.get(field.name)!);
        if (field.secret) sensitive.add(field.name);
      }
      integrations.push({
        id: entry.id,
        label: entry.label,
        names: presentFields.map((field) => field.name),
        fields: presentFields.map((field) => ({
          name: field.name,
          label: field.label,
          secret: field.secret,
          ...(field.multiline ? { multiline: true } : {}),
        })),
      });
    }
  } catch {
    return c.json({ error: 'secrets_unavailable' }, 503);
  }
  // The deploy target only means something next to the credential it deploys
  // with: the project owner's OAuth grant when the target names one (a fresh
  // access token, refreshed if it is about to lapse), else the token on the
  // project. Rule 2: only the owner's grant is ever used — a project with no
  // owner, or whose owner's grant no longer reaches the account, deploys with
  // nothing, and the fetch says why.
  //
  // A target the provider builds itself (builds: 'provider', e.g. a Pages
  // project on the Git integration) deploys by pushing branches, so a run
  // needs no Cloudflare deploy token at all: it gets the target's env for the
  // prompt (where previews appear, which branch is production) and nothing
  // else. No code path here reads Cloudflare during a run, so no token is
  // minted — not even a read-only one.
  const target = readDeployTarget(project.deploy_target);
  let cloudflareAbsent: string | null = null;
  if (target?.builds === 'provider' || target?.provider === 'app-store' || target?.provider === 'google-play') {
    // The provider builds it, or it ships to a store: the run is told where it
    // goes (store keys, when the project holds them, come from its secrets).
    Object.assign(env, deployTargetEnv(target));
  } else if (target?.connectionId && target.accountId) {
    const grant = await connectionForAccount(c.env, project.id, target.connectionId, target.accountId).catch(() => null);
    const access = grant ? await cloudflareAccess(c.env, grant).catch(() => null) : null;
    if (access) {
      env.CLOUDFLARE_API_TOKEN = access;
      env.CLOUDFLARE_ACCOUNT_ID = target.accountId;
      sensitive.add('CLOUDFLARE_API_TOKEN');
      const others = integrations.filter((entry) => entry.id !== 'cloudflare');
      integrations.length = 0;
      integrations.push(...others, {
        id: 'cloudflare',
        label: "Cloudflare (the client's connected account)",
        names: ['CLOUDFLARE_API_TOKEN', 'CLOUDFLARE_ACCOUNT_ID'],
        fields: [
          { name: 'CLOUDFLARE_API_TOKEN', label: 'API token', secret: true },
          { name: 'CLOUDFLARE_ACCOUNT_ID', label: 'Account ID', secret: false },
        ],
      });
      Object.assign(env, deployTargetEnv(target));
    } else {
      cloudflareAbsent = project.owner_user_id
        ? "the owner's Cloudflare connection is missing or lapsed"
        : 'the project has no owner';
    }
  } else if (integrations.some((entry) => entry.id === 'cloudflare')) Object.assign(env, deployTargetEnv(target));
  await c.env.DB.prepare('INSERT INTO credential_access (project_id, run_id, node_id, integrations, at) VALUES (?, ?, ?, ?, ?)')
    .bind(project.id, runId, nodeId, JSON.stringify(integrations.map((entry) => entry.id)), now())
    .run();
  c.header('Cache-Control', 'no-store');
  return c.json({ env, integrations, sensitive: [...sensitive], ...(cloudflareAbsent ? { cloudflare: cloudflareAbsent } : {}) });
});
node.get('/node/tickets/:ticketId/files/:fileId', async (c) => {
  const ticketId = Number(c.req.param('ticketId'));
  const nodeId = (c.req.query('nodeId') ?? '').trim().toLowerCase();
  if (!Number.isInteger(ticketId) || ticketId <= 0 || !nodeId) return c.json({ error: 'not_found' }, 404);
  if (!assertNodeIdentity(c.get('nodeAuth'), nodeId)) return c.json({ error: 'forbidden' }, 403);
  const holds = await c.env.DB.prepare(
    `SELECT r.id, t.project_id FROM ticket_runs r JOIN tickets t ON t.id = r.ticket_id
      WHERE r.ticket_id = ? AND r.node_id = ? AND r.status = 'running'`,
  )
    .bind(ticketId, nodeId)
    .first<{ id: number; project_id: string | null }>();
  if (!holds) return c.json({ error: 'not_holding' }, 403);
  const auth = c.get('nodeAuth');
  if (!assertRunAccess(auth, holds.id, nodeId)) return c.json({ error: 'forbidden' }, 403);
  if (holds.project_id && !assertProjectAccess(auth, holds.project_id)) return c.json({ error: 'forbidden' }, 403);
  return (await fileResponse(c.env, ticketId, c.req.param('fileId'), true)) ?? c.json({ error: 'not_found' }, 404);
});

/** A run's git bundle: the work, for a node that cannot push it anywhere. */
const BUNDLE_LIMIT = 50 * 1024 * 1024;
const bundleKey = (ticketId: number, runId: number) => `bundles/tickets/${ticketId}/run-${runId}.bundle`;

node.put('/node/runs/:runId/bundle', async (c) => {
  const runId = Number(c.req.param('runId'));
  const nodeId = (c.req.query('nodeId') ?? '').trim().toLowerCase();
  if (!Number.isInteger(runId) || runId <= 0 || !nodeId) return c.json({ error: 'not_found' }, 404);
  if (!assertRunAccess(c.get('nodeAuth'), runId, nodeId)) return c.json({ error: 'forbidden' }, 403);
  if (!c.env.FILES) return c.json({ error: 'files_unavailable' }, 503);
  const size = Number(c.req.header('content-length') ?? NaN);
  if (!Number.isFinite(size) || size <= 0) return c.json({ error: 'length_required' }, 411);
  if (size > BUNDLE_LIMIT) return c.json({ error: 'too_large' }, 413);
  const run = await c.env.DB.prepare(
    `SELECT r.ticket_id, t.project_id FROM ticket_runs r JOIN tickets t ON t.id = r.ticket_id
      WHERE r.id = ? AND r.node_id = ? AND r.status = 'running'`,
  )
    .bind(runId, nodeId)
    .first<{ ticket_id: number; project_id: string | null }>();
  if (!run) return c.json({ error: 'not_running' }, 409);
  if (run.project_id && !assertProjectAccess(c.get('nodeAuth'), run.project_id)) return c.json({ error: 'forbidden' }, 403);
  const body = await c.req.arrayBuffer();
  if (body.byteLength > BUNDLE_LIMIT) return c.json({ error: 'too_large' }, 413);
  await c.env.FILES.put(bundleKey(run.ticket_id, runId), body, { httpMetadata: { contentType: 'application/octet-stream' } });
  return c.json({ ok: true });
});

node.get('/node/runs/:runId/bundle', async (c) => {
  const runId = Number(c.req.param('runId'));
  const nodeId = (c.req.query('nodeId') ?? '').trim().toLowerCase();
  if (!Number.isInteger(runId) || runId <= 0 || !nodeId) return c.json({ error: 'not_found' }, 404);
  const auth = c.get('nodeAuth');
  if (!assertNodeIdentity(auth, nodeId)) return c.json({ error: 'forbidden' }, 403);
  if (!c.env.FILES) return c.json({ error: 'files_unavailable' }, 503);
  const run = await c.env.DB.prepare(
    `SELECT r.ticket_id, t.project_id FROM ticket_runs r JOIN tickets t ON t.id = r.ticket_id
      WHERE r.id = ? AND r.shared_to = 'bundle'`,
  )
    .bind(runId)
    .first<{ ticket_id: number; project_id: string | null }>();
  if (!run) return c.json({ error: 'not_found' }, 404);
  if (run.project_id && !assertProjectAccess(auth, run.project_id)) return c.json({ error: 'forbidden' }, 403);
  // Only for the run this caller holds on the same ticket. The bundle itself
  // may belong to an earlier run, so access is checked against the live run.
  const holds = await c.env.DB.prepare(`SELECT id FROM ticket_runs WHERE ticket_id = ? AND node_id = ? AND status = 'running'`)
    .bind(run.ticket_id, nodeId)
    .first<{ id: number }>();
  if (!holds || !assertRunAccess(auth, holds.id, nodeId)) return c.json({ error: 'not_holding' }, 403);
  const object = await c.env.FILES.get(bundleKey(run.ticket_id, runId));
  if (!object) return c.json({ error: 'not_found' }, 404);
  return new Response(object.body, { headers: { 'content-type': 'application/octet-stream', 'content-length': String(object.size) } });
});

/**
 * A run's Harness session log (zstd-compressed JSONL), so the admin views can
 * open the run's whole conversation from any machine. Same rules as the bundle.
 */
const SESSION_LIMIT = 50 * 1024 * 1024;

node.put('/node/runs/:runId/session', async (c) => {
  const runId = Number(c.req.param('runId'));
  const nodeId = (c.req.query('nodeId') ?? '').trim().toLowerCase();
  if (!Number.isInteger(runId) || runId <= 0 || !nodeId) return c.json({ error: 'not_found' }, 404);
  if (!assertRunAccess(c.get('nodeAuth'), runId, nodeId)) return c.json({ error: 'forbidden' }, 403);
  if (!c.env.FILES) return c.json({ error: 'files_unavailable' }, 503);
  const size = Number(c.req.header('content-length') ?? NaN);
  if (!Number.isFinite(size) || size <= 0) return c.json({ error: 'length_required' }, 411);
  if (size > SESSION_LIMIT) return c.json({ error: 'too_large' }, 413);
  const run = await c.env.DB.prepare(
    `SELECT r.ticket_id, t.project_id FROM ticket_runs r JOIN tickets t ON t.id = r.ticket_id
      WHERE r.id = ? AND r.node_id = ? AND r.status = 'running'`,
  )
    .bind(runId, nodeId)
    .first<{ ticket_id: number; project_id: string | null }>();
  if (!run) return c.json({ error: 'not_running' }, 409);
  if (run.project_id && !assertProjectAccess(c.get('nodeAuth'), run.project_id)) return c.json({ error: 'forbidden' }, 403);
  const body = await c.req.arrayBuffer();
  if (body.byteLength > SESSION_LIMIT) return c.json({ error: 'too_large' }, 413);
  await c.env.FILES.put(sessionKey(run.ticket_id, runId), body, { httpMetadata: { contentType: 'application/zstd' } });
  return c.json({ ok: true });
});

/**
 * Live steps from the agent the node is running: `{ nodeId, steps: [{ at,
 * kind, text }] }`, accepted only while the node still holds the run.
 */
node.post('/node/runs/:runId/steps', async (c) => {
  const runId = Number(c.req.param('runId'));
  const body = (await c.req.json().catch(() => null)) as { nodeId?: unknown; steps?: unknown } | null;
  const nodeId = typeof body?.nodeId === 'string' ? body.nodeId.trim().toLowerCase() : '';
  if (!Number.isInteger(runId) || runId <= 0 || !nodeId) return c.json({ error: 'not_found' }, 404);
  if (!assertRunAccess(c.get('nodeAuth'), runId, nodeId)) return c.json({ error: 'forbidden' }, 403);
  if (!(await runProjectAccess(c.env, c.get('nodeAuth'), runId))) return c.json({ error: 'forbidden' }, 403);
  const result = await appendSteps(c.env, runId, nodeId, cleanSteps(body?.steps));
  if (!result.ok) return c.json({ error: result.error }, 409);
  return c.json(result);
});

/**
 * Before/after pictures of the preview, taken by the node that ran the change.
 * Uploaded before the result, while the run is still open.
 */
node.post('/node/runs/:runId/screenshots', async (c) => {
  const runId = Number(c.req.param('runId'));
  if (!Number.isInteger(runId) || runId <= 0) return c.json({ error: 'not_found' }, 404);
  const auth = c.get('nodeAuth');
  const run = await c.env.DB.prepare(
    `SELECT r.ticket_id, r.node_id, t.project_id FROM ticket_runs r JOIN tickets t ON t.id = r.ticket_id
      WHERE r.id = ? AND r.status = 'running'`,
  )
    .bind(runId)
    .first<{ ticket_id: number; node_id: string | null; project_id: string | null }>();
  if (!run) return c.json({ error: 'not_running' }, 409);
  if (!assertRunAccess(auth, runId, run.node_id)) return c.json({ error: 'forbidden' }, 403);
  if (run.project_id && !assertProjectAccess(auth, run.project_id)) return c.json({ error: 'forbidden' }, 403);
  const body = (await c.req.json().catch(() => null)) as { before?: unknown; after?: unknown } | null;
  if (!body) return c.json({ error: 'bad_body' }, 400);
  const saved = await saveScreenshots(c.env, run.ticket_id, runId, body);
  return c.json({ ok: true, saved });
});

/**
 * A run's evidence: screenshots of each step and short screen recordings the
 * agent saved. They go on the ticket as a private run message with files, so
 * every thread shows them in place, before the result closes the run.
 */
node.post('/node/runs/:runId/evidence', async (c) => {
  const runId = Number(c.req.param('runId'));
  if (!Number.isInteger(runId) || runId <= 0) return c.json({ error: 'not_found' }, 404);
  const auth = c.get('nodeAuth');
  const run = await c.env.DB.prepare(
    `SELECT r.ticket_id, r.node_id, t.project_id FROM ticket_runs r JOIN tickets t ON t.id = r.ticket_id
      WHERE r.id = ? AND r.status = 'running'`,
  )
    .bind(runId)
    .first<{ ticket_id: number; node_id: string | null; project_id: string | null }>();
  if (!run) return c.json({ error: 'not_running' }, 409);
  if (!assertRunAccess(auth, runId, run.node_id)) return c.json({ error: 'forbidden' }, 403);
  if (run.project_id && !assertProjectAccess(auth, run.project_id)) return c.json({ error: 'forbidden' }, 403);
  if (!c.env.FILES) return c.json({ error: 'files_unavailable' }, 503);
  let form: FormData;
  try {
    form = await c.req.raw.formData();
  } catch {
    return c.json({ error: 'bad_body' }, 400);
  }
  const files: { name: string; data: ArrayBuffer }[] = [];
  for (const [key, value] of form.entries()) {
    if (key === 'files' && typeof value !== 'string' && value.size > 0) files.push({ name: value.name, data: await value.arrayBuffer() });
  }
  // Evidence is not a client upload: the ticket's file cap does not count it.
  const checked = checkUploads(files.filter((f) => VIEWABLE.has(fileType(f.name) ?? '')), 0);
  if (!checked.ok) return c.json({ error: checked.error, name: checked.name }, 400);
  if (!checked.uploads.length) return c.json({ ok: true, saved: [] });
  const caption = typeof form.get('caption') === 'string' ? String(form.get('caption')).slice(0, 500) : '';
  const t = now();
  const row = await c.env.DB.prepare(
    `INSERT INTO ticket_messages (ticket_id, author, body, internal, created_at) VALUES (?, 'runner', ?, 1, ?) RETURNING id`,
  )
    .bind(run.ticket_id, caption || `Evidence from run ${runId}`, t)
    .first<{ id: number }>();
  if (!row) return c.json({ error: 'insert_failed' }, 500);
  const saved = await storeFiles(c.env, run.ticket_id, row.id, checked.uploads);
  return c.json({ ok: true, saved: saved.map((f) => f.name) });
});

node.post('/node/runs/:runId/result', async (c) => {
  const runId = Number(c.req.param('runId'));
  if (!Number.isInteger(runId) || runId <= 0) return c.json({ error: 'not_found' }, 404);
  const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
  const nodeId = typeof body?.nodeId === 'string' ? body.nodeId.trim().toLowerCase() : '';
  const run = await c.env.DB.prepare(
    `SELECT r.ticket_id, t.project_id FROM ticket_runs r JOIN tickets t ON t.id = r.ticket_id WHERE r.id = ?`,
  )
    .bind(runId)
    .first<{ ticket_id: number; project_id: string | null }>();
  if (!run || !nodeId) return c.json({ error: 'not_found' }, 404);
  if (!assertRunAccess(c.get('nodeAuth'), runId, nodeId)) return c.json({ error: 'forbidden' }, 403);
  if (run.project_id && !assertProjectAccess(c.get('nodeAuth'), run.project_id)) return c.json({ error: 'forbidden' }, 403);

  const report = normalizeReport(body, 'claude');
  // A verdict is 'ship' or 'fix'; anything else is a malformed report.
  if (body?.verdict !== undefined && body.verdict !== null && report.verdict === null) {
    return c.json({ error: 'bad_verdict' }, 400);
  }
  // A bundle the node says it left must really be there.
  if (report.sharedTo === 'bundle' && !(await c.env.FILES?.head(bundleKey(run.ticket_id, runId)))) report.sharedTo = null;
  // So must a session log.
  if (report.sessionLog && !(await c.env.FILES?.head(sessionKey(run.ticket_id, runId)))) report.sessionLog = false;
  const done = await finishRun(c.env, run.ticket_id, report, { runId, nodeId });
  if (!done.ok) return c.json({ error: done.error }, done.error === 'not_found' ? 404 : done.error === 'verdict_not_review' ? 400 : 409);
  await revokeRunTokens(c.env, runId);

  // A content cycle reads its outbox from the summary. A failure here is not
  // worth failing the report: the run is already closed.
  if (!done.late) await finishContentCycle(c.env, run.ticket_id, report.summary, report.ok).catch(() => {});
  // An SEO cycle ticket reads the same block with findings instead of posts.
  if (!done.late) await finishSeoCycle(c.env, run.ticket_id, report.summary, report.ok).catch(() => {});
  // A guide cycle ticket reads it for the guide's PR.
  if (!done.late) await finishGuideCycle(c.env, run.ticket_id, report.summary, report.ok).catch(() => {});

  const id = run.ticket_id;
  // A first preview tells the client in their own language, with the link.
  if (!done.late) c.executionCtx.waitUntil(completeFirstPreview(c.env, id));
  c.executionCtx.waitUntil(notifyRunFinished(c.env, id, report, done, nodeId));
  return c.json({ ok: true, runCostUsd: report.costUsd });
});

/**
 * B7: Mediated connector proxy for isolated build/agent sandboxes.
 * Executes a P4 connector operation on behalf of a live run without ever
 * exposing raw vault secrets to the runner process.
 */
node.post('/node/runs/:runId/connector-proxy', async (c) => {
  const runId = Number(c.req.param('runId'));
  if (!Number.isInteger(runId) || runId <= 0) return c.json({ error: 'not_found' }, 404);
  const body = (await c.req.json().catch(() => null)) as {
    nodeId?: string;
    bindingId?: string;
    operation?: string;
    resource?: string;
    params?: Record<string, string>;
    body?: unknown;
    dryRun?: boolean;
  } | null;
  const nodeId = typeof body?.nodeId === 'string' ? body.nodeId.trim().toLowerCase() : '';
  if (!nodeId || !body?.bindingId || !body?.operation) return c.json({ error: 'bad_request' }, 400);
  if (!assertRunAccess(c.get('nodeAuth'), runId, nodeId)) return c.json({ error: 'forbidden' }, 403);

  const run = await c.env.DB.prepare(
    `SELECT r.ticket_id, r.node_id, r.status, p.id AS project_id, p.tenant_id
       FROM ticket_runs r
       JOIN tickets t ON t.id = r.ticket_id
       JOIN projects p ON p.id = t.project_id
      WHERE r.id = ?`,
  )
    .bind(runId)
    .first<{ ticket_id: number; node_id: string | null; status: string; project_id: string; tenant_id: string | null }>();
  if (!run || !run.tenant_id) return c.json({ error: 'not_found' }, 404);
  if (run.status !== 'running' || run.node_id !== nodeId) return c.json({ error: 'forbidden' }, 403);
  if (!assertProjectAccess(c.get('nodeAuth'), run.project_id)) return c.json({ error: 'forbidden' }, 403);

  const grants = [
    ...(await resolvePrincipalGrants(c.env, run.tenant_id, 'runner', nodeId)),
    ...(await resolvePrincipalGrants(c.env, run.tenant_id, 'runner', `run:${runId}`)),
  ];
  try {
    const out = await invokeConnectorOperation(c.env, {
      tenantId: run.tenant_id,
      projectId: run.project_id,
      bindingId: body.bindingId,
      operation: body.operation,
      resource: body.resource || `project:${run.project_id}`,
      params: body.params,
      body: body.body,
      principalType: 'runner',
      principalId: `run:${runId}`,
      callerGrants: grants,
      writeMode: body.dryRun ? 'dry_run' : 'deferred_outbox',
    });
    return c.json(out, out.status === 'blocked' ? 403 : 200);
  } catch (err) {
    return c.json({ error: String((err as Error).message || 'proxy_error') }, 400);
  }
});
