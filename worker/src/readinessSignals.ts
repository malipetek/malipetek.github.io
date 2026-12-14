/*
 * Readiness signals for the exact primary release of a site. A point-in-time
 * read never records, advances a site or calls a provider.
 */
import { now, type Env } from './shared.ts';
import { PLACEHOLDER_DEPLOY } from './sites.ts';

export type SignalKind = 'availability' | 'alert' | 'restore';
export type SignalState = 'recorded' | 'unknown' | 'failed' | 'stale';
export type SignalFinding = { state: SignalState; reason: string; observedAt: number | null };
export type ReadinessSignals = { monitoring: SignalFinding; recovery: SignalFinding };

const HOUR = 3600;
const MONITORING_WINDOW = 24 * HOUR;
const RECOVERY_WINDOW = 30 * 24 * HOUR;

// The receipt must be this project's ready primary site and its live production
// deploy: ours points at production_deploy, a client's Cloudflare site also at
// the mirrored pointer. Placeholder, preview and future receipts are refused.
const RELEASE_SQL = `
SELECT 1 FROM sites s
JOIN site_deploys d ON d.id = ? AND d.site_id = s.id AND d.project_id = ?
WHERE s.id = ? AND s.project_id = ? AND s.is_primary = 1
  AND s.state = 'ready'
  AND d.id <> ?
  AND d.created_at > 0 AND d.created_at <= ?
  AND s.production_deploy = d.id
  AND (s.host = 'ours' OR (s.host = 'cloudflare' AND s.cloudflare_production_deploy = d.id))
LIMIT 1`;

export async function recordSignal(
  env: Env,
  projectId: string,
  siteId: string,
  deployId: string,
  kind: SignalKind,
  ok: boolean,
  actorId: string,
): Promise<boolean> {
  const actor = actorId.trim();
  if (!actor) return false;
  const at = now();
  const inserted = await env.DB.prepare(
    `INSERT INTO readiness_signals
       (project_id, site_id, deploy_id, kind, ok, actor_id, observed_at, created_at)
     SELECT ?, ?, ?, ?, ?, ?, ?, ?
     WHERE EXISTS (${RELEASE_SQL})`,
  )
    .bind(
      projectId, siteId, deployId, kind, ok ? 1 : 0, actor, at, at,
      deployId, projectId, siteId, projectId, PLACEHOLDER_DEPLOY, at,
    )
    .run();
  return Number(inserted.meta?.changes ?? 0) === 1;
}

type SignalRow = { kind: SignalKind; ok: number; observed_at: number };
const RANK: Record<SignalState, number> = { failed: 0, stale: 1, unknown: 2, recorded: 3 };

function assess(kind: SignalKind, row: SignalRow | undefined, at: number, window: number): SignalFinding {
  if (!row) return { state: 'unknown', reason: `${kind}_missing`, observedAt: null };
  const observedAt = row.observed_at;
  if (observedAt > at) return { state: 'unknown', reason: `${kind}_future`, observedAt };
  if (at - observedAt > window) return { state: 'stale', reason: `${kind}_stale`, observedAt };
  if (!row.ok) return { state: 'failed', reason: `${kind}_failed`, observedAt };
  return { state: 'recorded', reason: `${kind}_recorded`, observedAt };
}

function combine(
  kinds: SignalKind[],
  latest: Map<SignalKind, SignalRow>,
  at: number,
  window: number,
  reason: string,
): SignalFinding {
  const parts = kinds.map((kind) => assess(kind, latest.get(kind), at, window));
  const worst = parts.reduce((a, b) => (RANK[b.state] < RANK[a.state] ? b : a));
  if (worst.state !== 'recorded') return worst;
  return { state: 'recorded', reason, observedAt: Math.min(...parts.map((p) => p.observedAt ?? 0)) };
}

export async function readSignals(
  env: Env,
  projectId: string,
  siteId: string,
  deployId: string,
  at: number,
): Promise<ReadinessSignals> {
  const { results } = await env.DB.prepare(
    `WITH ranked AS (
       SELECT id, kind, ok, observed_at,
              ROW_NUMBER() OVER (PARTITION BY kind ORDER BY observed_at DESC, id DESC) AS row_no
         FROM readiness_signals
        WHERE project_id = ? AND site_id = ? AND deploy_id = ?
     )
     SELECT kind, ok, observed_at FROM ranked WHERE row_no = 1`,
  )
    .bind(projectId, siteId, deployId)
    .all<SignalRow>();
  const latest = new Map<SignalKind, SignalRow>();
  for (const row of results ?? []) latest.set(row.kind, row);
  return {
    monitoring: combine(['availability', 'alert'], latest, at, MONITORING_WINDOW, 'availability_and_alert_current'),
    recovery: combine(['restore'], latest, at, RECOVERY_WINDOW, 'restore_current'),
  };
}
