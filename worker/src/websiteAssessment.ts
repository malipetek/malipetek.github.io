import type { Env } from './shared.ts';
import { PLACEHOLDER_DEPLOY } from './sites.ts';
import { parseWatchmenConfig } from './watchmen.ts';
import { readSignals } from './readinessSignals.ts';

// A point-in-time read. Never provision, advance a site, run a check or call a provider here.
// The receipt must belong to this primary site. A project-wide successful run is not proof.
const evidenceSql = `
SELECT p.watchmen_config, s.id AS site, s.state, s.host, s.production_deploy AS desired,
       s.cloudflare_production_deploy AS mirrored, d.created_at AS receipt,
       r.status AS run_status, r.finished_at, r.verify_ok,
       NULLIF(TRIM(r.verify_command), '') IS NOT NULL AS checked,
       (SELECT MAX(created_at) FROM watchman_runs WHERE project_id=p.id) AS last_watch
FROM projects p
LEFT JOIN sites s ON s.project_id=p.id AND s.is_primary=1
LEFT JOIN site_deploys d ON d.site_id=s.id AND d.project_id=p.id
  AND d.id=s.production_deploy AND d.id<>?
  AND (s.host='ours' OR (s.host='cloudflare' AND s.cloudflare_production_deploy=d.id))
LEFT JOIN tickets t ON t.id=d.ticket_id AND t.project_id=p.id AND t.kind='client'
  AND (t.site_id=s.id OR t.site_id IS NULL)
LEFT JOIN ticket_runs r ON r.id=(
  SELECT id FROM ticket_runs WHERE ticket_id=t.id AND commit_sha=d.commit_sha
    AND NULLIF(TRIM(commit_sha),'') IS NOT NULL ORDER BY id DESC LIMIT 1
)
WHERE p.id=?`;

type Evidence = {
  watchmen_config: string; site: string | null; state: string | null; host: string | null;
  desired: string | null; mirrored: string | null; receipt: number | null;
  run_status: string | null; finished_at: number | null; verify_ok: number | null;
  checked: number; last_watch: number | null;
};
type State = 'recorded' | 'missing' | 'unknown' | 'failed' | 'stale';
const finding = (state: State, reason: string, observedAt: number | null = null) => ({ state, reason, observedAt });

function site(e: Evidence) {
  if (!e.site) return finding('missing', 'no_primary_site');
  if (e.state === 'failed') return finding('failed', 'site_failed');
  return e.state === 'ready' ? finding('recorded', 'primary_site') : finding('unknown', 'site_not_ready');
}

function release(e: Evidence, now: number) {
  if (site(e).state !== 'recorded') return finding('unknown', 'site_not_ready');
  if (!e.desired || e.desired === PLACEHOLDER_DEPLOY) return finding('missing', 'no_production_release');
  if (e.host === 'cloudflare' && e.mirrored !== e.desired) return finding('unknown', 'mirror_unconfirmed');
  if (!e.receipt || e.receipt <= 0 || e.receipt > now) return finding('unknown', 'receipt_unconfirmed');
  return finding('recorded', 'production_receipt', e.receipt);
}

function verification(e: Evidence, now: number) {
  if (release(e, now).state !== 'recorded') return finding('unknown', 'no_verified_release');
  if (!e.finished_at || e.finished_at < 0 || e.finished_at > now) return finding('unknown', 'no_completed_check');
  if (!e.checked || e.verify_ok == null) return finding('unknown', 'no_check_result');
  if (e.verify_ok === 0) return finding('failed', 'checks_failed', e.finished_at);
  if (e.run_status !== 'ok' || e.verify_ok !== 1) return finding('unknown', 'no_successful_run');
  return finding('recorded', 'revision_checked', e.finished_at);
}

function watchmen(e: Evidence, now: number) {
  if (!parseWatchmenConfig(e.watchmen_config).enabled) return finding('missing', 'watchmen_disabled');
  if (!e.last_watch || e.last_watch < 0 || e.last_watch > now) return finding('unknown', 'no_watchman_record');
  // Watchmen run daily. Allow one missed cycle before flagging an old record.
  if (now - e.last_watch > 48 * 3600) return finding('stale', 'watchmen_stale', e.last_watch);
  return finding('recorded', 'project_check_recorded', e.last_watch);
}

// These are prerequisite checks, not a score. Manual gates can never be satisfied
// by a successful build, configured Watchmen or a previous deployment.
const registry = {
  site, release, verification, watchmen,
  monitoring: () => finding('unknown', 'uptime_and_alerts_unverified'),
  recovery: () => finding('unknown', 'restore_unverified'),
  authority: () => finding('unknown', 'operating_permission_unconfirmed'),
  capacity: () => finding('unknown', 'cost_and_capacity_unassessed'),
};

export async function websiteAssessment(env: Env, projectId: string, assessedAt = Math.floor(Date.now() / 1000)) {
  const evidence = await env.DB.prepare(evidenceSql).bind(PLACEHOLDER_DEPLOY, projectId).first<Evidence>();
  if (!evidence) return null;
  const signals = evidence.site && evidence.desired && release(evidence, assessedAt).state === 'recorded'
    ? await readSignals(env, projectId, evidence.site, evidence.desired, assessedAt)
    : null;
  const findings = Object.entries(registry).map(([capability, evaluate]) => {
    if (signals && capability === 'monitoring') return { capability, ...signals.monitoring };
    if (signals && capability === 'recovery') return { capability, ...signals.recovery };
    return { capability, ...evaluate(evidence, assessedAt) };
  });
  const needsSetup = findings.some(f => ['missing', 'stale', 'failed'].includes(f.state));
  return {
    projectId, template: 'website_maintenance', assessedAt,
    decision: needsSetup ? 'preparation_required' : 'human_review',
    acceptsResponsibility: false, findings,
  };
}
