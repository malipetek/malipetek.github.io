/*
 * Authoritative landing and live-delivery observation for a ticket.
 *
 * Execution (ticket_runs), verification (verify_ok / pre-review), acceptance
 * (tickets.status), landing (landed_ref / landed_sha) and live delivery are
 * separate facts. A successful run or git push to main does not prove a change
 * is live, and a desired pointer does not prove Cloudflare mirrored it.
 */
import { describeTarget, readDeployTarget } from './hosting.ts';
import { getSettings } from './queue.ts';
import { PLACEHOLDER_DEPLOY, siteView, type SiteRow } from './sites.ts';
import type { Env } from './shared.ts';

export interface TicketLandView {
  requestedAt: number | null;
  ref: string | null;
  sha: string | null;
  error: string | null;
  failedAt: number | null;
}

export type DeliveryStatus = 'live' | 'preview' | 'pending' | 'failed' | 'not_live' | 'unknown';

export interface TicketDeliveryView {
  status: DeliveryStatus;
  source: 'ours' | 'cloudflare_mirror' | 'external' | 'none';
  targetLabel: string | null;
  productionUrl: string | null;
  previewUrl: string | null;
  liveCommitSha: string | null;
  liveDeployId: string | null;
  liveTicketId: number | null;
  liveDeployedAt: number | null;
  desiredCommitSha: string | null;
  desiredDeployId: string | null;
  previewCommitSha: string | null;
  previewDeployId: string | null;
  previewTicketId: number | null;
  matchesRevision: boolean;
  comparedSha: string | null;
  provider: string | null;
  builds: string | null;
  productionBranch: string | null;
  error: string | null;
  reason: string;
}

interface DeployRow {
  id: string;
  ticket_id: number | null;
  commit_sha: string | null;
  created_at: number;
}

const LAND_FAIL_PREFIX = 'Could not land: ';
const LAND_OK_PREFIX = 'Landed on ';

function sameSha(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false;
  const x = a.trim().toLowerCase();
  const y = b.trim().toLowerCase();
  if (!x || !y) return false;
  if (x === y) return true;
  return Math.min(x.length, y.length) >= 7 && (x.startsWith(y) || y.startsWith(x));
}

function realDeployId(id: string | null | undefined): string | null {
  return id && id !== PLACEHOLDER_DEPLOY ? id : null;
}

function deployMatches(deploy: DeployRow | null, comparedSha: string | null, ticketId: number): boolean {
  if (!deploy) return false;
  if (comparedSha) return sameSha(deploy.commit_sha, comparedSha);
  return deploy.ticket_id === ticketId;
}

/**
 * Structured land state for a ticket. When the last land attempt failed,
 * surface the error and timestamp instead of leaving it buried in private notes.
 */
export async function ticketLandView(
  env: Env,
  ticketId: number,
  row: { land_requested_at: number | null; landed_ref: string | null; landed_sha: string | null } | null,
): Promise<TicketLandView> {
  const requestedAt = row?.land_requested_at ?? null;
  const ref = row?.landed_ref ?? null;
  const sha = row?.landed_sha ?? null;
  if (requestedAt !== null || ref || sha) {
    return { requestedAt, ref, sha, error: null, failedAt: null };
  }
  const latestNote = await env.DB.prepare(
    `SELECT body, created_at FROM ticket_messages
      WHERE ticket_id = ? AND author = 'system' AND internal = 1
        AND (body LIKE 'Could not land: %' OR body LIKE 'Landed on %')
      ORDER BY created_at DESC, id DESC LIMIT 1`,
  )
    .bind(ticketId)
    .first<{ body: string; created_at: number }>();
  if (latestNote?.body.startsWith(LAND_FAIL_PREFIX)) {
    const error = latestNote.body.slice(LAND_FAIL_PREFIX.length).trim() || 'Land failed.';
    return { requestedAt: null, ref: null, sha: null, error, failedAt: latestNote.created_at };
  }
  if (latestNote?.body.startsWith(LAND_OK_PREFIX)) {
    return { requestedAt: null, ref: null, sha: null, error: null, failedAt: null };
  }
  return { requestedAt: null, ref: null, sha: null, error: null, failedAt: null };
}

async function loadDeploys(env: Env, ids: Array<string | null>): Promise<Map<string, DeployRow>> {
  const unique = [...new Set(ids.filter((id): id is string => Boolean(id)))];
  const map = new Map<string, DeployRow>();
  if (!unique.length) return map;
  const placeholders = unique.map(() => '?').join(', ');
  const { results } = await env.DB.prepare(
    `SELECT id, ticket_id, commit_sha, created_at FROM site_deploys WHERE id IN (${placeholders})`,
  )
    .bind(...unique)
    .all<DeployRow>();
  for (const row of results ?? []) map.set(row.id, row);
  return map;
}

function emptyDelivery(partial: Partial<TicketDeliveryView> & Pick<TicketDeliveryView, 'status' | 'source' | 'reason'>): TicketDeliveryView {
  return {
    targetLabel: null,
    productionUrl: null,
    previewUrl: null,
    liveCommitSha: null,
    liveDeployId: null,
    liveTicketId: null,
    liveDeployedAt: null,
    desiredCommitSha: null,
    desiredDeployId: null,
    previewCommitSha: null,
    previewDeployId: null,
    previewTicketId: null,
    matchesRevision: false,
    comparedSha: null,
    provider: null,
    builds: null,
    productionBranch: null,
    error: null,
    ...partial,
  };
}

/**
 * Authoritative live-delivery state for a ticket.
 *
 * - PTech-hosted sites (`host = 'ours'`): live revision comes from the deploy
 *   pointed at by `sites.production_deploy` (rollbacks move that pointer).
 * - Cloudflare-mirrored sites (`host = 'cloudflare'`): live revision comes from
 *   `sites.cloudflare_production_deploy`, never the desired `production_deploy`
 *   pointer alone. A mirror error or lag is reported honestly.
 * - External deploy targets (`projects.deploy_target`): remain `unknown` until
 *   an authoritative provider observation exists.
 */
export async function ticketDeliveryView(
  env: Env,
  input: {
    ticketId: number;
    projectId: string | null;
    siteId: string | null;
    comparedSha: string | null;
  },
): Promise<TicketDeliveryView> {
  const { ticketId, projectId, siteId, comparedSha } = input;
  if (!projectId) {
    return emptyDelivery({ status: 'unknown', source: 'none', comparedSha, reason: 'no_project' });
  }

  const site = siteId
    ? await env.DB.prepare('SELECT * FROM sites WHERE id = ? AND project_id = ?').bind(siteId, projectId).first<SiteRow>()
    : await env.DB.prepare('SELECT * FROM sites WHERE project_id = ? AND is_primary = 1 LIMIT 1').bind(projectId).first<SiteRow>();

  if (site) {
    const { sitesDomain } = await getSettings(env);
    const view = siteView(site, sitesDomain);
    const desiredProdId = realDeployId(site.production_deploy);
    const desiredPreviewId = realDeployId(site.preview_deploy);
    const cfProdId = realDeployId(site.cloudflare_production_deploy);
    const cfPreviewId = realDeployId(site.cloudflare_preview_deploy);
    const deploys = await loadDeploys(env, [desiredProdId, desiredPreviewId, cfProdId, cfPreviewId]);

    const targetLabel = site.name || site.slug;
    if (site.host === 'cloudflare') {
      const liveDeploy = cfProdId ? (deploys.get(cfProdId) ?? null) : null;
      const desiredDeploy = desiredProdId ? (deploys.get(desiredProdId) ?? null) : null;
      const previewDeploy = cfPreviewId ? (deploys.get(cfPreviewId) ?? null) : null;
      const mirrorPending = Boolean(desiredProdId && desiredProdId !== cfProdId);
      const liveMatches = !mirrorPending && deployMatches(liveDeploy, comparedSha, ticketId);
      const previewMatches = deployMatches(previewDeploy, comparedSha, ticketId);

      let status: DeliveryStatus;
      let reason: string;
      let error: string | null = site.cloudflare_error || site.rebuild_error || site.error || null;
      if (site.state === 'failed') {
        status = 'failed';
        reason = 'site_failed';
      } else if (site.cloudflare_error && mirrorPending) {
        status = 'failed';
        reason = 'cloudflare_mirror_failed';
      } else if (mirrorPending) {
        status = 'pending';
        reason = 'cloudflare_mirror_pending';
      } else if (site.rebuild_requested_at) {
        status = 'pending';
        reason = 'site_rebuild_pending';
      } else if (liveMatches) {
        status = 'live';
        reason = 'cloudflare_live_confirmed';
        error = null;
      } else if (previewMatches) {
        status = 'preview';
        reason = 'cloudflare_preview_only';
      } else if (cfProdId) {
        status = 'not_live';
        reason = 'different_live_revision';
      } else if (site.cloudflare_error) {
        status = 'failed';
        reason = 'cloudflare_mirror_failed';
      } else {
        status = 'unknown';
        reason = 'cloudflare_deploy_unconfirmed';
      }

      return emptyDelivery({
        status,
        source: 'cloudflare_mirror',
        targetLabel,
        productionUrl: view?.cloudflare?.productionUrl ?? null,
        previewUrl: view?.cloudflare?.previewUrl ?? null,
        liveCommitSha: liveDeploy?.commit_sha ?? null,
        liveDeployId: cfProdId,
        liveTicketId: liveDeploy?.ticket_id ?? null,
        liveDeployedAt: site.cloudflare_deployed_at ?? liveDeploy?.created_at ?? null,
        desiredCommitSha: desiredDeploy?.commit_sha ?? null,
        desiredDeployId: desiredProdId,
        previewCommitSha: previewDeploy?.commit_sha ?? null,
        previewDeployId: cfPreviewId,
        previewTicketId: previewDeploy?.ticket_id ?? null,
        matchesRevision: liveMatches,
        comparedSha,
        provider: 'cloudflare',
        error,
        reason,
      });
    }

    const liveDeploy = desiredProdId ? (deploys.get(desiredProdId) ?? null) : null;
    const previewDeploy = desiredPreviewId ? (deploys.get(desiredPreviewId) ?? null) : null;
    const liveMatches = deployMatches(liveDeploy, comparedSha, ticketId);
    const previewMatches = deployMatches(previewDeploy, comparedSha, ticketId);

    let status: DeliveryStatus;
    let reason: string;
    let error: string | null = site.rebuild_error || site.error || null;
    if (site.state === 'failed') {
      status = 'failed';
      reason = 'site_failed';
    } else if (site.rebuild_error && !liveMatches) {
      status = 'failed';
      reason = 'site_rebuild_failed';
    } else if (site.rebuild_requested_at && !liveMatches) {
      status = 'pending';
      reason = 'site_rebuild_pending';
    } else if (liveMatches) {
      status = 'live';
      reason = 'ptech_live_confirmed';
      error = null;
    } else if (previewMatches) {
      status = 'preview';
      reason = 'ptech_preview_only';
    } else {
      status = 'not_live';
      reason = desiredProdId ? 'different_live_revision' : 'site_not_published';
    }

    return emptyDelivery({
      status,
      source: 'ours',
      targetLabel,
      productionUrl: view?.productionUrl ?? null,
      previewUrl: view?.previewUrl ?? null,
      liveCommitSha: liveDeploy?.commit_sha ?? null,
      liveDeployId: desiredProdId,
      liveTicketId: liveDeploy?.ticket_id ?? null,
      liveDeployedAt: liveDeploy?.created_at ?? null,
      desiredCommitSha: liveDeploy?.commit_sha ?? null,
      desiredDeployId: desiredProdId,
      previewCommitSha: previewDeploy?.commit_sha ?? null,
      previewDeployId: desiredPreviewId,
      previewTicketId: previewDeploy?.ticket_id ?? null,
      matchesRevision: liveMatches,
      comparedSha,
      provider: 'ptech',
      error,
      reason,
    });
  }

  const project = await env.DB.prepare('SELECT deploy_target FROM projects WHERE id = ?')
    .bind(projectId)
    .first<{ deploy_target: string | null }>();
  const target = readDeployTarget(project?.deploy_target);
  if (target) {
    return emptyDelivery({
      status: 'unknown',
      source: 'external',
      targetLabel: describeTarget(target),
      comparedSha,
      provider: target.provider,
      builds: target.builds ?? 'fleet',
      productionBranch: target.productionBranch ?? null,
      reason: 'external_target_unobserved',
    });
  }

  return emptyDelivery({
    status: 'unknown',
    source: 'none',
    comparedSha,
    reason: 'no_deploy_target',
  });
}

/**
 * The small receipt a client may read: whether the project's own check passed,
 * and whether that exact run is observed live. It deliberately carries no
 * command, output, provider error or internal reason.
 */
export async function clientReceipt(
  env: Env,
  ticket: { id: number; status: string; project_id: string | null; site_id?: unknown; latest_run_status?: unknown },
) {
  const unknown = { verification: 'unknown', delivery: 'unknown', previewDeployId: null };
  if (ticket.status !== 'review' && ticket.status !== 'done') return unknown;
  const run = await env.DB.prepare(
    `SELECT status, commit_sha, verify_ok, NULLIF(TRIM(verify_command), '') IS NOT NULL AS checked FROM ticket_runs WHERE ticket_id = ? ORDER BY id DESC LIMIT 1`,
  )
    .bind(ticket.id)
    .first<{ status: string; commit_sha: string | null; verify_ok: number | null; checked: number }>();
  if (!run || run.status !== 'ok' || ticket.latest_run_status !== run.status) return unknown;
  const verification = !run.checked || run.verify_ok == null ? 'unknown' : run.verify_ok === 1 ? 'passed' : 'failed';
  if (!run.commit_sha?.trim()) return { ...unknown, verification };
  let result: TicketDeliveryView;
  try {
    result = await ticketDeliveryView(env, {
      ticketId: ticket.id,
      projectId: ticket.project_id,
      siteId: typeof ticket.site_id === 'string' ? ticket.site_id : null,
      comparedSha: run.commit_sha,
    });
  } catch {
    return { ...unknown, verification };
  }
  return { verification, delivery: result.status, previewDeployId: result.status === 'preview' ? result.previewDeployId : null };
}
