/*
 * Software Factory Phase 3 — Watchmen and the Friday Executive Digest.
 *
 * Watchmen are scheduled, read-only checks on a project (conversion,
 * reliability, operations). What they spot becomes a *proposed* zero-spend
 * ticket (`proposed = 1`, `proposal_source = 'watchman'`) with a default work
 * packet — never auto-approved, never auto-published, deduplicated against
 * open proposals and strictly capped per UTC day. The Friday digest mails the
 * project owner a plain-English week in review, once per ISO week.
 */
import { now, type Env } from './shared.ts';
import { shippedShotsForEmail, stripEmailHtml } from './screenshots.ts';
import { aiCents, billOf } from '../../src/lib/pricing.js';
import { buildDefaultWorkPacket, parseHouseRules, parseProtectedAreas } from './factory.ts';

export interface WatchmenConfig {
  enabled: boolean;
  conversion: boolean;
  reliability: boolean;
  operations: boolean;
  dailyProposalCap: number;
  runWhen?: string;
}

export const DEFAULT_WATCHMEN_CONFIG: WatchmenConfig = {
  enabled: false,
  conversion: false,
  reliability: true,
  operations: false,
  dailyProposalCap: 3,
};

/** Validated watchmen config, or false when the input is unusable. */
export function cleanWatchmenConfig(raw: unknown): WatchmenConfig | false {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const value = raw as Record<string, unknown>;
  const config: WatchmenConfig = { ...DEFAULT_WATCHMEN_CONFIG };
  for (const key of ['enabled', 'conversion', 'reliability', 'operations'] as const) {
    if (value[key] === undefined) continue;
    if (typeof value[key] !== 'boolean') return false;
    config[key] = value[key];
  }
  const rawCap = value.dailyProposalCap !== undefined ? value.dailyProposalCap : value.dailyCap;
  if (rawCap !== undefined) {
    if (typeof rawCap !== 'number' || !Number.isInteger(rawCap) || rawCap < 1 || rawCap > 10) return false;
    config.dailyProposalCap = rawCap;
  }
  if (value.runWhen !== undefined) {
    if (value.runWhen === null) {
      delete config.runWhen;
    } else if (typeof value.runWhen === 'string') {
      const cleaned = value.runWhen.trim().slice(0, 300);
      if (cleaned) config.runWhen = cleaned;
      else delete config.runWhen;
    } else {
      return false;
    }
  }
  return config;
}

const STOP_WORDS = new Set([
  'only', 'when', 'act', 'run', 'if', 'the', 'and', 'for', 'with', 'that', 'this', 'from', 'are', 'about', 'there', 'have', 'been', 'into', 'over', 'your', 'our', 'any', 'real', 'issue', 'issues',
]);

/**
 * Plain-English "Only act when…" filter (inspired by Capy automations):
 * keeps noisy channels and watchmen focused on what the team cares about.
 * Uses DeepSeek when configured; falls back to fast deterministic matching.
 */
export async function matchesRunWhen(
  env: Env,
  runWhen: string | undefined | null,
  candidate: { area?: string; title: string; detail: string },
  fetchImpl: typeof fetch = fetch,
): Promise<{ allow: boolean; reason?: string }> {
  const rule = (runWhen ?? '').trim();
  if (!rule) return { allow: true };
  const haystack = `${candidate.area ?? ''} ${candidate.title} ${candidate.detail}`.toLowerCase();

  if (env.DEEPSEEK_API_KEY) {
    const base = (env.DEEPSEEK_API_BASE || 'https://api.deepseek.com').replace(/\/+$/, '');
    try {
      const res = await fetchImpl(`${base}/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${env.DEEPSEEK_API_KEY}` },
        body: JSON.stringify({
          model: env.DEEPSEEK_MODEL || 'deepseek-chat',
          temperature: 0,
          max_tokens: 120,
          response_format: { type: 'json_object' },
          messages: [
            {
              role: 'system',
              content:
                'Decide if an incoming finding/message matches the project owner\'s "Only act when…" filter. Reply JSON only: {"allow":boolean,"reason":"short phrase"}.',
            },
            {
              role: 'user',
              content: `Filter rule: ${rule}\nArea: ${candidate.area ?? 'general'}\nTitle: ${candidate.title}\nDetail: ${candidate.detail.slice(0, 1000)}`,
            },
          ],
        }),
        signal: AbortSignal.timeout(12_000),
      });
      if (res.ok) {
        const data = (await res.json()) as { choices?: { message?: { content?: string } }[] };
        const parsed = JSON.parse(data.choices?.[0]?.message?.content ?? '{}') as { allow?: unknown; reason?: unknown };
        if (typeof parsed.allow === 'boolean') {
          return {
            allow: parsed.allow,
            reason: typeof parsed.reason === 'string' ? parsed.reason.slice(0, 120) : undefined,
          };
        }
      }
    } catch {
      /* fall through to deterministic matcher */
    }
  }

  // Deterministic matcher: handle explicit exclusions ("not X", "ignore X", "no X") first, then require at least one keyword overlap.
  const lowerRule = rule.toLowerCase();
  const negMatch = /\b(?:not|ignore|skip|exclude|no)\s+([a-z0-9_-]{3,})/.exec(lowerRule);
  if (negMatch && haystack.includes(negMatch[1])) {
    return { allow: false, reason: `excluded_${negMatch[1]}` };
  }
  const tokens = lowerRule
    .replace(/[^a-z0-9\s-]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 3 && !STOP_WORDS.has(w) && !(negMatch && w === negMatch[1]));
  if (!tokens.length) return { allow: true };
  const hit = tokens.some((tok) => haystack.includes(tok) || (tok.endsWith('s') && tok.length > 4 && haystack.includes(tok.slice(0, -1))));
  return hit ? { allow: true } : { allow: false, reason: 'run_when_mismatch' };
}

/** Watchmen config off the database (a JSON string), tolerating anything. */
export function parseWatchmenConfig(json: unknown): WatchmenConfig {
  if (json && typeof json === 'object' && !Array.isArray(json)) {
    return cleanWatchmenConfig(json) || { ...DEFAULT_WATCHMEN_CONFIG };
  }
  if (typeof json !== 'string') return { ...DEFAULT_WATCHMEN_CONFIG };
  try {
    return cleanWatchmenConfig(JSON.parse(json)) || { ...DEFAULT_WATCHMEN_CONFIG };
  } catch {
    return { ...DEFAULT_WATCHMEN_CONFIG };
  }
}

/** `YYYY-MM-DD` in UTC — the key the daily proposal cap resets on. */
export function utcDayKey(nowSec: number = now()): string {
  return new Date(nowSec * 1000).toISOString().slice(0, 10);
}

/** `YYYY-Www` in UTC (ISO-8601 week), e.g. 2026-W48. */
export function isoWeekKey(nowSec: number = now()): string {
  const d = new Date(nowSec * 1000);
  // ISO week: the Thursday of this week decides the week-year.
  const thursday = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  thursday.setUTCDate(thursday.getUTCDate() + 3 - ((thursday.getUTCDay() + 6) % 7));
  const yearStart = new Date(Date.UTC(thursday.getUTCFullYear(), 0, 1));
  const week = Math.floor((thursday.getTime() - yearStart.getTime()) / 86400000 / 7) + 1;
  return `${thursday.getUTCFullYear()}-W${String(week).padStart(2, '0')}`;
}

export interface WatchmanFinding {
  area: 'conversion' | 'reliability' | 'operations';
  title: string;
  detail: string;
  ticketId?: number;
  reason?: string;
}

export interface WatchmanRunSummary {
  projectId: string;
  created: number;
  skippedCap: boolean;
  checksRun: number;
  findings: WatchmanFinding[];
}

interface ProjectWatchRow {
  id: string;
  name: string;
  owner_user_id: string | null;
  created_by: string | null;
  watchmen_config: string;
  house_rules: string;
  protected_areas: string;
}

interface SiteRow {
  state: string;
  custom_domain: string | null;
  cloudflare_production_url: string | null;
  cloudflare_preview_url: string | null;
  preview_deploy: string | null;
  production_deploy: string | null;
  rebuild_error: string | null;
  updated_at: number;
}

/** The user a watchman ticket is filed under: owner, creator, or any member. */
async function ticketUserFor(env: Env, project: ProjectWatchRow): Promise<string | null> {
  if (project.owner_user_id) return project.owner_user_id;
  if (project.created_by) return project.created_by;
  const member = await env.DB.prepare('SELECT user_id FROM user_projects WHERE project_id = ? LIMIT 1')
    .bind(project.id)
    .first<{ user_id: string }>();
  return member?.user_id ?? null;
}

async function countTodayProposals(env: Env, projectId: string, dayStartUnix: number): Promise<number> {
  const row = await env.DB.prepare(
    `SELECT COUNT(*) AS n FROM tickets
      WHERE project_id = ? AND proposal_source = 'watchman' AND created_at >= ?`,
  )
    .bind(projectId, dayStartUnix)
    .first<{ n: number }>();
  return row?.n ?? 0;
}

/** Titles of open watchman proposals, so a finding is never filed twice. */
async function openWatchmanTitles(env: Env, projectId: string): Promise<Set<string>> {
  const { results } = await env.DB.prepare(
    `SELECT title FROM tickets
      WHERE project_id = ? AND proposal_source = 'watchman' AND status NOT IN ('done', 'declined')`,
  )
    .bind(projectId)
    .all<{ title: string }>();
  return new Set((results ?? []).map((row) => row.title));
}

async function fileProposal(
  env: Env,
  project: ProjectWatchRow,
  userId: string,
  finding: WatchmanFinding,
  t: number,
): Promise<number | null> {
  const areas = parseProtectedAreas(project.protected_areas);
  const packet = buildDefaultWorkPacket({ title: finding.title, body: finding.detail, protectedAreas: areas });
  const reporter = `Watchman (${finding.area})`;
  const ticket = await env.DB.prepare(
    `INSERT INTO tickets (user_id, project_id, title, status, attention, kind, requires, proposed, proposal_source, reporter_name, work_packet, created_at, updated_at)
     VALUES (?, ?, ?, 'new', 'checked', 'client', '[]', 1, 'watchman', ?, ?, ?, ?) RETURNING id`,
  )
    .bind(userId, project.id, finding.title.slice(0, 120), reporter, JSON.stringify(packet), t, t)
    .first<{ id: number }>();
  if (!ticket) return null;
  await env.DB.prepare(`INSERT INTO ticket_messages (ticket_id, author, body, internal, created_at) VALUES (?, 'system', ?, 0, ?)`)
    .bind(
      ticket.id,
      `The ${finding.area} watchman noticed this during its daily check: ${finding.detail}\n\nThis is a proposal only. Nothing happens until a person approves it.`,
      t,
    )
    .run();
  return ticket.id;
}

/**
 * Run the enabled watchmen for one project, or for every active project that
 * has a watchmen config. A cron run (no projectId) skips projects that
 * already ran today; an explicit projectId is a manual run and always runs.
 * Never throws: fetch failures become findings, not errors.
 */
export async function runProjectWatchmen(
  env: Env,
  opts?: { projectId?: string; nowSec?: number; fetchImpl?: typeof fetch },
): Promise<WatchmanRunSummary[]> {
  const fetchImpl = opts?.fetchImpl ?? fetch;
  const nowSec = opts?.nowSec ?? now();
  const dayKey = utcDayKey(nowSec);
  const dayStartUnix = Math.floor(Date.parse(`${dayKey}T00:00:00Z`) / 1000);

  const projects = opts?.projectId
    ? await env.DB.prepare(
        `SELECT id, name, owner_user_id, created_by, watchmen_config, house_rules, protected_areas FROM projects WHERE id = ?`,
      )
        .bind(opts.projectId)
        .all<ProjectWatchRow>()
    : await env.DB.prepare(
        `SELECT id, name, owner_user_id, created_by, watchmen_config, house_rules, protected_areas FROM projects WHERE watchmen_config != '{}'`,
      ).all<ProjectWatchRow>();

  const summaries: WatchmanRunSummary[] = [];
  for (const project of projects.results ?? []) {
    const config = parseWatchmenConfig(project.watchmen_config);
    if (!config.enabled) {
      if (opts?.projectId) {
        summaries.push({ projectId: project.id, created: 0, skippedCap: false, checksRun: 0, findings: [] });
      }
      continue;
    }
    if (!opts?.projectId) {
      const ran = await env.DB.prepare('SELECT 1 AS x FROM watchman_runs WHERE project_id = ? AND run_day = ? LIMIT 1')
        .bind(project.id, dayKey)
        .first<{ x: number }>();
      if (ran) continue; // once per UTC day per project
    }

    const remaining = Math.max(0, config.dailyProposalCap - (await countTodayProposals(env, project.id, dayStartUnix)));
    const areas = (['reliability', 'conversion', 'operations'] as const).filter((area) => config[area]);
    let checksRun = 0;
    let findings: WatchmanFinding[] = [];
    let liveHtml: string | null = null;
    let site: SiteRow | null = null;

    if (config.reliability || config.conversion) {
      site = await env.DB.prepare(
        `SELECT state, custom_domain, cloudflare_production_url, cloudflare_preview_url, preview_deploy, production_deploy, rebuild_error, updated_at
           FROM sites WHERE project_id = ? ORDER BY is_primary DESC, updated_at DESC LIMIT 1`,
      )
        .bind(project.id)
        .first<SiteRow>();
    }

    if (config.reliability) {
      checksRun += 1;
      try {
        if (site && (site.state === 'failed' || (site.rebuild_error ?? '').trim())) {
          findings.push({
            area: 'reliability',
            title: 'Site build needs attention',
            detail: `The site's latest build${site.state === 'failed' ? ' failed' : ''}${site.rebuild_error ? ` with this error: ${site.rebuild_error.slice(0, 300)}` : ''}. Visitors may be seeing an old or broken version.`,
          });
        } else if (site) {
          const url = site.custom_domain
            ? `https://${site.custom_domain}`
            : site.cloudflare_production_url || site.cloudflare_preview_url || null;
          if (url) {
            try {
              const res = await fetchImpl(url, { signal: AbortSignal.timeout(8000) });
              if (res.status >= 400) {
                findings.push({
                  area: 'reliability',
                  title: `Live site returned HTTP ${res.status}`,
                  detail: `Fetching ${url} answered with HTTP ${res.status}. Visitors hitting the site right now see an error instead of the page.`,
                });
              } else {
                liveHtml = (await res.text()).slice(0, 200_000);
              }
            } catch {
              findings.push({
                area: 'reliability',
                title: 'Live site could not be reached',
                detail: `Fetching ${url} failed outright (network error or timeout). Visitors may be unable to reach the site at all.`,
              });
            }
          }
        }
      } catch (error) {
        console.warn('watchman_reliability_failed', project.id, String(error));
      }
      // 2+ failed runs in the last 24 h with no human word since.
      checksRun += 1;
      try {
        const failed = await env.DB.prepare(
          `SELECT COUNT(*) AS n FROM ticket_runs r JOIN tickets t ON t.id = r.ticket_id
            WHERE t.project_id = ? AND r.status = 'failed' AND r.started_at >= ?`,
        )
          .bind(project.id, nowSec - 86400)
          .first<{ n: number }>();
        if ((failed?.n ?? 0) >= 2) {
          const human = await env.DB.prepare(
            `SELECT COUNT(*) AS n FROM ticket_messages m JOIN tickets t ON t.id = m.ticket_id
              WHERE t.project_id = ? AND m.author IN ('client', 'ali') AND m.created_at >= ?`,
          )
            .bind(project.id, nowSec - 86400)
            .first<{ n: number }>();
          if ((human?.n ?? 0) === 0) {
            findings.push({
              area: 'reliability',
              title: 'Repeated run failures need a human look',
              detail: `${failed!.n} work runs failed in the last 24 hours and nobody has replied since. The work is likely stuck in a loop a person should untangle.`,
            });
          }
        }
      } catch (error) {
        console.warn('watchman_run_check_failed', project.id, String(error));
      }
    }

    if (config.conversion) {
      checksRun += 1;
      try {
        if (liveHtml !== null) {
          const missing: string[] = [];
          if (!/<title[^>]*>\s*\S/i.test(liveHtml)) missing.push('a page title');
          if (!/<meta[^>]+name=["']description["']/i.test(liveHtml)) missing.push('a meta description');
          if (!/<meta[^>]+name=["']viewport["']/i.test(liveHtml)) missing.push('a viewport tag');
          if (/<body[^>]*>\s*<\/body>/i.test(liveHtml)) missing.push('any visible content (the body is empty)');
          if (missing.length) {
            findings.push({
              area: 'conversion',
              title: 'Live page is missing basics visitors and search engines need',
              detail: `The live page is missing ${missing.join(', ')}. Every visitor and every search result is affected.`,
            });
          }
        }
        if (
          site &&
          site.preview_deploy &&
          site.preview_deploy !== site.production_deploy &&
          site.updated_at < nowSec - 7 * 86400
        ) {
          findings.push({
            area: 'conversion',
            title: 'A finished preview has been waiting more than 7 days',
            detail: 'The preview build differs from what is live and has sat unshipped for over a week. Either publish it or say what is blocking it.',
          });
        }
      } catch (error) {
        console.warn('watchman_conversion_failed', project.id, String(error));
      }
    }

    if (config.operations) {
      checksRun += 1;
      try {
        const waiting = await env.DB.prepare(
          `SELECT COUNT(*) AS n FROM tickets
            WHERE project_id = ? AND status IN ('new', 'review') AND updated_at < ?`,
        )
          .bind(project.id, nowSec - 72 * 3600)
          .first<{ n: number }>();
        if ((waiting?.n ?? 0) > 0) {
          findings.push({
            area: 'operations',
            title: `${waiting!.n} request${waiting!.n === 1 ? ' has' : 's have'} waited more than 72 hours`,
            detail: `${waiting!.n} open request${waiting!.n === 1 ? '' : 's'} in "new" or "review" have not moved in over 72 hours. A quick decision on each unblocks real work.`,
          });
        }
        const ticketCount = await env.DB.prepare('SELECT COUNT(*) AS n FROM tickets WHERE project_id = ?')
          .bind(project.id)
          .first<{ n: number }>();
        if ((ticketCount?.n ?? 0) >= 3 && parseHouseRules(project.house_rules).length === 0) {
          findings.push({
            area: 'operations',
            title: 'Project has no house rules yet',
            detail: 'This project already has several requests but no house rules. A few plain rules (what never to touch, how to check work) make every future change safer.',
          });
        }
      } catch (error) {
        console.warn('watchman_operations_failed', project.id, String(error));
      }
    }

    // Never spam a duplicate proposal.
    const openTitles = await openWatchmanTitles(env, project.id);
    findings = findings.filter((finding) => !openTitles.has(finding.title.slice(0, 120)));

    const userId = await ticketUserFor(env, project);
    const t = nowSec;
    let created = 0;
    let skippedCap = false;
    const perAreaCreated: Record<string, number> = {};
    for (const finding of findings) {
      if (config.runWhen) {
        const verdict = await matchesRunWhen(env, config.runWhen, finding, fetchImpl);
        if (!verdict.allow) {
          finding.reason = verdict.reason || 'run_when_filtered';
          continue;
        }
      }
      if (created >= remaining) {
        skippedCap = true;
        finding.reason = 'daily_cap';
        continue;
      }
      if (!userId) {
        finding.reason = 'no_user';
        continue;
      }
      const ticketId = await fileProposal(env, project, userId, finding, t);
      if (ticketId !== null) {
        finding.ticketId = ticketId;
        created += 1;
        perAreaCreated[finding.area] = (perAreaCreated[finding.area] ?? 0) + 1;
      }
    }

    for (const area of areas) {
      const areaFindings = findings.filter((f) => f.area === area);
      await env.DB.prepare(
        `INSERT INTO watchman_runs (project_id, run_day, area, status, proposals_created, summary, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
        .bind(
          project.id,
          dayKey,
          area,
          areaFindings.length ? 'attention' : 'ok',
          perAreaCreated[area] ?? 0,
          areaFindings.length ? areaFindings.map((f) => f.title).join('; ').slice(0, 500) : null,
          t,
        )
        .run();
    }

    summaries.push({ projectId: project.id, created, skippedCap, checksRun, findings });
  }
  return summaries;
}

/* ——————————————————— Friday executive digest ——————————————————— */

export interface WeeklyDigest {
  projectId: string;
  projectName: string;
  weekKey: string;
  fromUnix: number;
  toUnix: number;
  shippedCount: number;
  shippedTitles: string[];
  reportersHelped: number;
  watchmanProposedCount: number;
  openProposedCount: number;
  houseRulesCount: number;
  spendCents: number;
  summaryText: string;
}

/** The week in review for one project; null when the project does not exist. */
export async function buildWeeklyDigest(env: Env, projectId: string, nowSec: number = now()): Promise<WeeklyDigest | null> {
  const project = await env.DB.prepare('SELECT id, name, house_rules, owner_user_id FROM projects WHERE id = ?')
    .bind(projectId)
    .first<{ id: string; name: string; house_rules: string; owner_user_id: string | null }>();
  if (!project) return null;

  const toUnix = nowSec;
  const fromUnix = nowSec - 7 * 86400;
  const weekKey = isoWeekKey(nowSec);

  // Review handoffs are internal work: the digest a project owner reads never
  // counts them, shipped titles, spend or time included.
  const [shipped, reporters, watchmanProposed, openProposed, ai, human] = await Promise.all([
    env.DB.prepare(
      `SELECT title FROM tickets WHERE project_id = ? AND status = 'done' AND updated_at >= ? AND review_of IS NULL ORDER BY updated_at DESC`,
    )
      .bind(projectId, fromUnix)
      .all<{ title: string }>(),
    env.DB.prepare(
      `SELECT COUNT(DISTINCT reporter_name) AS n FROM tickets
        WHERE project_id = ? AND reporter_name IS NOT NULL AND updated_at >= ? AND review_of IS NULL`,
    )
      .bind(projectId, fromUnix)
      .first<{ n: number }>(),
    env.DB.prepare(
      `SELECT COUNT(*) AS n FROM tickets
        WHERE project_id = ? AND proposal_source = 'watchman' AND created_at >= ? AND review_of IS NULL`,
    )
      .bind(projectId, fromUnix)
      .first<{ n: number }>(),
    env.DB.prepare(
      `SELECT COUNT(*) AS n FROM tickets
        WHERE project_id = ? AND proposed = 1 AND status NOT IN ('done', 'declined') AND review_of IS NULL`,
    )
      .bind(projectId)
      .first<{ n: number }>(),
    env.DB.prepare(
      `SELECT COALESCE(SUM(r.cost_micro_usd), 0) AS micro
         FROM ticket_runs r JOIN tickets t ON t.id = r.ticket_id
        WHERE t.project_id = ? AND r.started_at >= ? AND t.review_of IS NULL`,
    )
      .bind(projectId, fromUnix)
      .first<{ micro: number }>(),
    env.DB.prepare(
      `SELECT human_seconds FROM tickets
        WHERE project_id = ? AND first_preview = 0 AND updated_at >= ? AND review_of IS NULL`,
    )
      .bind(projectId, fromUnix)
      .all<{ human_seconds: number }>(),
  ]);

  const shippedTitles = (shipped.results ?? []).map((row) => row.title);
  const spendCents =
    aiCents(ai?.micro ?? 0) +
    (human.results ?? []).reduce((sum, row) => sum + billOf({ humanSeconds: row.human_seconds, aiMicroUsd: 0 }).timeCents, 0);
  const houseRulesCount = parseHouseRules(project.house_rules).length;

  const lines: string[] = [];
  lines.push(
    shippedTitles.length
      ? `Shipped this week: ${shippedTitles.length} change${shippedTitles.length === 1 ? '' : 's'} (${shippedTitles.slice(0, 5).join('; ')}${shippedTitles.length > 5 ? '; …' : ''}).`
      : 'Nothing shipped this week.',
  );
  if ((reporters?.n ?? 0) > 0) lines.push(`${reporters!.n} team member${reporters!.n === 1 ? '' : 's'} filed or got updates on requests.`);
  if ((watchmanProposed?.n ?? 0) > 0)
    lines.push(`The watchmen spotted ${watchmanProposed!.n} possible improvement${watchmanProposed!.n === 1 ? '' : 's'} and filed ${watchmanProposed!.n === 1 ? 'it' : 'them'} for your approval.`);
  if ((openProposed?.n ?? 0) > 0)
    lines.push(`${openProposed!.n} proposal${openProposed!.n === 1 ? ' is' : 's are'} waiting for your decision; approving one is all it takes to start it.`);
  lines.push(`House rules in place: ${houseRulesCount}.`);
  lines.push(`Spend this week: $${(spendCents / 100).toFixed(2)}.`);

  return {
    projectId,
    projectName: project.name,
    weekKey,
    fromUnix,
    toUnix,
    shippedCount: shippedTitles.length,
    shippedTitles: shippedTitles.slice(0, 5),
    reportersHelped: reporters?.n ?? 0,
    watchmanProposedCount: watchmanProposed?.n ?? 0,
    openProposedCount: openProposed?.n ?? 0,
    houseRulesCount,
    spendCents,
    summaryText: lines.map((line) => `- ${line}`).join('\n'),
  };
}

/** The portal origin, for signed picture URLs (same rule as portal.ts siteUrl; no import cycle). */
const portalBase = (env: Env) => (env.PORTAL_URL || env.SITE_URL || 'https://ptechsolutions.net').replace(/\/+$/, '');

/** Digest mail through the unpinned MAILER binding; false when not configured. */
async function mailOwner(env: Env, to: string, mail: { subject: string; text: string; html?: string }): Promise<boolean> {
  if (!env.MAILER) {
    console.warn('mailer_not_configured', to, mail.subject);
    return false;
  }
  try {
    await env.MAILER.send({
      from: { email: env.PORTAL_FROM_EMAIL || 'portal@ptechsolutions.net', name: 'PTech Solutions' },
      to,
      ...mail,
    });
    return true;
  } catch (error) {
    console.error('digest_mail_failed', error);
    return false;
  }
}

/**
 * Friday Executive Digest: mails each digest-enabled project's owner the week
 * in review. Fridays UTC from 13:00 only (unless `force`), and strictly once
 * per ISO week per project (`projects.last_digest_week`).
 */
export async function sendWeeklyDigests(
  env: Env,
  opts?: { projectId?: string; nowSec?: number; force?: boolean },
): Promise<Array<{ projectId: string; sent: boolean; skipped?: string; digest?: WeeklyDigest }>> {
  const nowSec = opts?.nowSec ?? now();
  const force = opts?.force === true;
  const weekKey = isoWeekKey(nowSec);
  const friday = new Date(nowSec * 1000).getUTCDay() === 5 && new Date(nowSec * 1000).getUTCHours() >= 13;

  const projects = opts?.projectId
    ? await env.DB.prepare('SELECT id, name, owner_user_id, last_digest_week FROM projects WHERE id = ?')
        .bind(opts.projectId)
        .all<{ id: string; name: string; owner_user_id: string | null; last_digest_week: string | null }>()
    : await env.DB.prepare('SELECT id, name, owner_user_id, last_digest_week FROM projects WHERE digest_enabled = 1')
        .all<{ id: string; name: string; owner_user_id: string | null; last_digest_week: string | null }>();

  const out: Array<{ projectId: string; sent: boolean; skipped?: string; digest?: WeeklyDigest }> = [];
  for (const project of projects.results ?? []) {
    if (!force && !friday) {
      out.push({ projectId: project.id, sent: false, skipped: 'not_friday' });
      continue;
    }
    if (!force && project.last_digest_week === weekKey) {
      out.push({ projectId: project.id, sent: false, skipped: 'already_sent' });
      continue;
    }
    if (!project.owner_user_id) {
      out.push({ projectId: project.id, sent: false, skipped: 'no_owner' });
      continue;
    }
    const owner = await env.DB.prepare('SELECT email FROM users WHERE id = ?')
      .bind(project.owner_user_id)
      .first<{ email: string }>();
    if (!owner?.email) {
      out.push({ projectId: project.id, sent: false, skipped: 'no_owner' });
      continue;
    }
    const digest = await buildWeeklyDigest(env, project.id, nowSec);
    if (!digest) {
      out.push({ projectId: project.id, sent: false, skipped: 'no_project' });
      continue;
    }
    const text = `Hello,\n\nHere is the plain-English summary of last week on ${project.name}:\n\n${digest.summaryText}\n\nYou can answer, approve or decline anything in your client portal.\n\nPTech Solutions`;
    // What shipped, as the pages look now: a strip of real "after" captures.
    const cells = await shippedShotsForEmail(env, project.id, nowSec - 7 * 86400, portalBase(env));
    const html = stripEmailHtml(text, cells, (title) => `${title} on ${project.name}, after the change`);
    const sent = await mailOwner(env, owner.email, {
      subject: `Your week on ${project.name} (${weekKey})`,
      text,
      ...(html ? { html } : {}),
    });
    if (sent) {
      await env.DB.prepare('UPDATE projects SET last_digest_week = ? WHERE id = ?').bind(weekKey, project.id).run();
      out.push({ projectId: project.id, sent: true, digest });
    } else {
      out.push({ projectId: project.id, sent: false, skipped: 'mail_failed', digest });
    }
  }
  return out;
}
