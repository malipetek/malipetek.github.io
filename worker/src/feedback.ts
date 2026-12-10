/*
 * Feedback intake: what users tell a project through a provider (TestFlight
 * screenshots first; store reviews and crash reports next) becomes the
 * project's work, the same way for every source.
 *
 * A source is one catalog entry: the provider whose target it serves, the
 * integration whose project secrets it reads, and `pull`, which returns
 * normalized items. `fileFeedback` is the one path every source shares:
 * it skips items already filed (intake_items), then files each new one as a
 * proposal when the project's product runs in factory mode (the approval
 * inbox and the backlog), or as a new ticket otherwise. Screenshots are
 * copied onto the ticket, because the provider's links expire.
 */
import { googleServiceToken, signAppStoreConnectJwt } from './integrations.ts';
import { inviteFields } from './invite.ts';
import { INTEGRATION_CATALOG } from './solutions.ts';
import { openProjectSecret } from './projectAccess.ts';
import { readDeployTarget, type DeployTarget } from './hosting.ts';
import { checkUploads } from './files.ts';
import type { Env } from './shared.ts';
import { DEFAULT_ATTENTION } from '../../src/lib/pricing.js';

export type FeedbackItem = {
  /** The provider's id for the item: the dedupe key. */
  externalId: string;
  createdAt: number;
  text: string;
  reporter: string | null;
  /** Facts a developer needs, one per line: build, device, OS, locale. */
  context: string[];
  attachments: { name: string; url: string }[];
};

type Fetch = typeof fetch;
type Fields = Record<string, string>;

export type FeedbackSource = {
  id: string;
  label: string;
  /** The deploy-target provider this source reads from. */
  provider: DeployTarget['provider'];
  /** Project secrets the source needs, by integration field name. */
  needs: string[];
  /** The catalog integration it reads through; an invite to PTech's identity can stand in for the keys. */
  integration: string;
  pull(input: { target: DeployTarget; fields: Fields; since: number | null }, fetchImpl?: Fetch): Promise<FeedbackItem[]>;
};

const ASC = 'https://api.appstoreconnect.apple.com/v1';
const TIMEOUT_MS = 15_000;
const MAX_PAGES = 5;
const FIRST_PULL_DAYS = 30;

async function ascGet(path: string, jwt: string, fetchImpl: Fetch): Promise<any> {
  const res = await fetchImpl(path.startsWith('http') ? path : `${ASC}${path}`, {
    headers: { authorization: `Bearer ${jwt}` },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const body = await res.json().catch(() => null) as any;
  if (!res.ok) {
    const detail = body?.errors?.[0]?.detail ?? body?.errors?.[0]?.title ?? `HTTP ${res.status}`;
    throw new Error(`App Store Connect: ${detail}`);
  }
  return body;
}

/** One TestFlight screenshot submission, with its included build and tester. */
export function testflightItem(row: any, included: any[]): FeedbackItem {
  const a = row?.attributes ?? {};
  const rel = (name: string) => {
    const ref = row?.relationships?.[name]?.data;
    return ref ? included.find((i) => i.type === ref.type && i.id === ref.id)?.attributes ?? null : null;
  };
  const build = rel('build');
  const tester = rel('tester');
  const name = [tester?.firstName, tester?.lastName].filter(Boolean).join(' ').trim();
  const reporter = name || tester?.email || a.email || null;
  const context = [
    build?.version ? `Build ${build.version}` : null,
    [a.deviceModel, a.osVersion ? `iOS ${a.osVersion}` : null].filter(Boolean).join(', ') || null,
    a.locale ? `Locale ${a.locale}` : null,
    a.connectionType ? `Network ${a.connectionType}` : null,
    typeof a.batteryPercentage === 'number' ? `Battery ${a.batteryPercentage}%` : null,
  ].filter((line): line is string => Boolean(line));
  const shots = Array.isArray(a.screenshots) ? a.screenshots : [];
  return {
    externalId: String(row.id),
    createdAt: Math.floor(Date.parse(a.createdDate ?? '') / 1000) || Math.floor(Date.now() / 1000),
    text: String(a.comment ?? '').trim(),
    reporter,
    context,
    attachments: shots
      .filter((s: any) => typeof s?.url === 'string')
      .map((s: any, i: number) => ({ name: `testflight-${row.id}-${i + 1}.jpg`, url: s.url })),
  };
}

export const FEEDBACK_SOURCES: FeedbackSource[] = [
  {
    id: 'testflight',
    label: 'TestFlight feedback',
    provider: 'app-store',
    integration: 'app-store-connect',
    needs: ['ASC_KEY_ID', 'ASC_PRIVATE_KEY'],
    async pull({ target, fields, since }, fetchImpl = fetch) {
      const { jwt } = await signAppStoreConnectJwt(fields);
      const apps = await ascGet(`/apps?filter[bundleId]=${encodeURIComponent(target.name)}&limit=1`, jwt, fetchImpl);
      const appId = apps?.data?.[0]?.id;
      if (!appId) throw new Error(`App Store Connect has no app ${target.name} this key can see.`);
      const items: FeedbackItem[] = [];
      let next: string | null = `/apps/${appId}/betaFeedbackScreenshotSubmissions?limit=200&sort=-createdDate&include=build,tester`;
      for (let page = 0; next && page < MAX_PAGES; page++) {
        const body = await ascGet(next, jwt, fetchImpl);
        const included = Array.isArray(body?.included) ? body.included : [];
        let older = false;
        for (const row of Array.isArray(body?.data) ? body.data : []) {
          const item = testflightItem(row, included);
          if (since !== null && item.createdAt < since) { older = true; break; }
          items.push(item);
        }
        next = older ? null : body?.links?.next ?? null;
      }
      return items;
    },
  },
];

/** One Play review: the latest user comment, its stars, app version and device. */
export function playReviewItem(review: any): FeedbackItem | null {
  const user = (Array.isArray(review?.comments) ? review.comments : []).map((c: any) => c?.userComment).find(Boolean);
  if (!user || !review?.reviewId) return null;
  const stars = typeof user.starRating === 'number' ? '★'.repeat(user.starRating) + '☆'.repeat(Math.max(0, 5 - user.starRating)) : null;
  return {
    externalId: String(review.reviewId),
    createdAt: Number(user.lastModified?.seconds) || Math.floor(Date.now() / 1000),
    text: String(user.text ?? '').trim(),
    reporter: typeof review.authorName === 'string' && review.authorName ? review.authorName : null,
    context: [
      stars,
      user.appVersionName ? `Version ${user.appVersionName}` : null,
      [user.device, user.androidOsVersion ? `Android API ${user.androidOsVersion}` : null].filter(Boolean).join(', ') || null,
      user.reviewerLanguage ? `Language ${user.reviewerLanguage}` : null,
    ].filter((line): line is string => Boolean(line)),
    attachments: [],
  };
}

FEEDBACK_SOURCES.push({
  id: 'play-reviews',
  label: 'Google Play review',
  provider: 'google-play',
  integration: 'google-play',
  needs: ['GOOGLE_PLAY_SERVICE_ACCOUNT_JSON'],
  async pull({ target, fields, since }, fetchImpl = fetch) {
    const token = await googleServiceToken(fields.GOOGLE_PLAY_SERVICE_ACCOUNT_JSON, 'https://www.googleapis.com/auth/androidpublisher', fetchImpl);
    const items: FeedbackItem[] = [];
    let next: string | null = null;
    for (let page = 0; page < MAX_PAGES; page++) {
      const url = new URL(`https://androidpublisher.googleapis.com/androidpublisher/v3/applications/${encodeURIComponent(target.name)}/reviews`);
      url.searchParams.set('maxResults', '100');
      if (next) url.searchParams.set('token', next);
      const res = await fetchImpl(url, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(TIMEOUT_MS) });
      const body = await res.json().catch(() => null) as any;
      if (!res.ok) throw new Error(`Google Play: ${body?.error?.message ?? `HTTP ${res.status}`}`);
      for (const review of Array.isArray(body?.reviews) ? body.reviews : []) {
        const item = playReviewItem(review);
        if (item && (since === null || item.createdAt >= since)) items.push(item);
      }
      next = body?.tokenPagination?.nextPageToken ?? null;
      if (!next) break;
    }
    return items;
  },
});

export const feedbackSource = (id: string) => FEEDBACK_SOURCES.find((s) => s.id === id) ?? null;

/** The title a ticket gets: the comment's first line, or who sent it. */
export function feedbackTitle(item: FeedbackItem, label: string): string {
  const first = item.text.split('\n').map((l) => l.trim()).find(Boolean) ?? '';
  const title = first || `${label}${item.reporter ? ` from ${item.reporter}` : ''}`;
  return title.length > 120 ? `${title.slice(0, 117)}…` : title;
}

/** The first message: the words, then the facts, then where it came from. */
export function feedbackBody(item: FeedbackItem, label: string): string {
  const parts = [item.text || '(No comment, screenshot only.)'];
  if (item.context.length) parts.push(item.context.join(' · '));
  parts.push(`${label}${item.reporter ? ` from ${item.reporter}` : ''}, ${new Date(item.createdAt * 1000).toISOString().slice(0, 10)}.`);
  return parts.join('\n\n');
}

async function projectFields(env: Env, projectId: string, names: string[]): Promise<Fields> {
  const wanted = [...new Set([...names, 'ASC_ISSUER_ID'])];
  const rows = (await env.DB.prepare(
    `SELECT name, value_enc FROM project_secrets WHERE project_id = ? AND name IN (${wanted.map(() => '?').join(',')})`,
  ).bind(projectId, ...wanted).all<{ name: string; value_enc: string }>()).results ?? [];
  const fields: Fields = {};
  for (const row of rows) fields[row.name] = await openProjectSecret(env, projectId, row.name, row.value_enc);
  return fields;
}

/** Whether the project's product runs in factory mode: feedback is then a proposal for the backlog. */
async function factoryMode(env: Env, projectId: string): Promise<boolean> {
  const row = await env.DB.prepare(
    'SELECT pr.factory_enabled FROM projects p LEFT JOIN products pr ON pr.id = p.product_id WHERE p.id = ?',
  ).bind(projectId).first<{ factory_enabled: number | null }>();
  return Boolean(row?.factory_enabled);
}

async function screenshots(item: FeedbackItem, fetchImpl: Fetch) {
  const files: { name: string; data: ArrayBuffer }[] = [];
  for (const a of item.attachments.slice(0, 4)) {
    try {
      const res = await fetchImpl(a.url, { signal: AbortSignal.timeout(TIMEOUT_MS) });
      if (res.ok) files.push({ name: a.name, data: await res.arrayBuffer() });
    } catch { /* a lost screenshot never blocks the ticket */ }
  }
  const checked = checkUploads(files, 0);
  return checked.ok ? checked.uploads : [];
}

export type PullResult = { source: string; filed: number; skipped: number; error: string | null; mode: 'proposal' | 'ticket' | null };

type Poster = (ticketId: number, text: string, uploads: Awaited<ReturnType<typeof screenshots>>, t: number) => Promise<unknown>;

/**
 * Pull one source for one project and file what is new. Never throws: the
 * result says what happened, and intake_state keeps it for the next read.
 */
export async function pullFeedback(
  env: Env,
  projectId: string,
  sourceId: string,
  post: Poster,
  fetchImpl: Fetch = fetch,
): Promise<PullResult> {
  const source = feedbackSource(sourceId);
  const t = Math.floor(Date.now() / 1000);
  const done = async (result: PullResult) => {
    await env.DB.prepare(
      `INSERT INTO intake_state (project_id, source, pulled_at, filed, error) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(project_id, source) DO UPDATE SET pulled_at = excluded.pulled_at, filed = intake_state.filed + excluded.filed, error = excluded.error`,
    ).bind(projectId, sourceId, t, result.filed, result.error).run();
    return result;
  };
  if (!source) return { source: sourceId, filed: 0, skipped: 0, error: 'unknown_source', mode: null };
  const project = await env.DB.prepare('SELECT id, owner_user_id, created_by, deploy_target FROM projects WHERE id = ?')
    .bind(projectId).first<{ id: string; owner_user_id: string | null; created_by: string | null; deploy_target: string | null }>();
  if (!project) return { source: sourceId, filed: 0, skipped: 0, error: 'not_found', mode: null };
  const target = readDeployTarget(project.deploy_target);
  if (!target || target.provider !== source.provider) {
    return done({ source: sourceId, filed: 0, skipped: 0, error: `This project does not ship to ${source.provider}.`, mode: null });
  }
  let fields = await projectFields(env, projectId, source.needs);
  if (source.needs.some((n) => !fields[n])) {
    // No pasted key: the client may have invited PTech's own identity instead.
    const entry = INTEGRATION_CATALOG.find((i) => i.id === source.integration);
    const invited = entry ? await inviteFields(env, projectId, entry) : null;
    if (invited) fields = { ...fields, ...invited };
  }
  const missing = source.needs.filter((n) => !fields[n]);
  if (missing.length) return done({ source: sourceId, filed: 0, skipped: 0, error: `Missing ${missing.join(', ')}: connect ${INTEGRATION_CATALOG.find((i) => i.id === source.integration)?.label ?? source.integration} on the project.`, mode: null });
  const owner = project.owner_user_id ?? project.created_by;
  if (!owner) return done({ source: sourceId, filed: 0, skipped: 0, error: 'The project has no owner to file tickets for.', mode: null });

  const last = await env.DB.prepare('SELECT pulled_at FROM intake_state WHERE project_id = ? AND source = ? AND error IS NULL')
    .bind(projectId, sourceId).first<{ pulled_at: number | null }>();
  let items: FeedbackItem[];
  try {
    // A day of overlap: dedupe makes re-reading safe, and late items still land.
    // The first pull reaches back 30 days: older feedback is about builds long gone.
    items = await source.pull({ target, fields, since: last?.pulled_at ? last.pulled_at - 86_400 : t - FIRST_PULL_DAYS * 86_400 }, fetchImpl);
  } catch (error) {
    return done({ source: sourceId, filed: 0, skipped: 0, error: (error as Error).message.slice(0, 300), mode: null });
  }
  const proposal = await factoryMode(env, projectId);
  let filed = 0;
  let skipped = 0;
  // Oldest first, so the backlog reads in the order people said things.
  // Tickets are filed first (fast); the slow part, copying screenshots, runs
  // a few at a time after, so one pull fits in a request.
  const jobs: { ticketId: number; item: FeedbackItem }[] = [];
  for (const item of [...items].sort((a, b) => a.createdAt - b.createdAt)) {
    const claimed = await env.DB.prepare(
      'INSERT INTO intake_items (project_id, source, external_id, created_at) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING RETURNING external_id',
    ).bind(projectId, sourceId, item.externalId, t).first<{ external_id: string }>();
    if (!claimed) { skipped++; continue; }
    const ticket = await env.DB.prepare(
      `INSERT INTO tickets (user_id, project_id, title, status, attention, kind, worked_by, requires, created_at, updated_at, proposed, proposal_source, reporter_name)
       VALUES (?, ?, ?, 'new', ?, 'client', 'fleet', '[]', ?, ?, ?, 'feedback', ?) RETURNING id`,
    ).bind(owner, projectId, feedbackTitle(item, source.label), DEFAULT_ATTENTION, item.createdAt, t, proposal ? 1 : 0, (item.reporter ?? source.label).slice(0, 80))
      .first<{ id: number }>();
    if (!ticket) continue;
    await env.DB.prepare('UPDATE intake_items SET ticket_id = ? WHERE project_id = ? AND source = ? AND external_id = ?')
      .bind(ticket.id, projectId, sourceId, item.externalId).run();
    jobs.push({ ticketId: ticket.id, item });
    filed++;
  }
  for (let i = 0; i < jobs.length; i += 4) {
    await Promise.all(jobs.slice(i, i + 4).map(async ({ ticketId, item }) => {
      await post(ticketId, feedbackBody(item, source.label), await screenshots(item, fetchImpl), t);
    }));
  }
  return done({ source: sourceId, filed, skipped, error: null, mode: proposal ? 'proposal' : 'ticket' });
}

/** Every source that fits a project's target, for the read and the schedule. */
export function sourcesFor(target: DeployTarget | null): FeedbackSource[] {
  return target ? FEEDBACK_SOURCES.filter((s) => s.provider === target.provider) : [];
}

/** The schedule: each project with a fitting source, at most once an hour. */
export async function pullAllFeedback(env: Env, post: Poster): Promise<void> {
  const rows = (await env.DB.prepare(
    `SELECT p.id, p.deploy_target, s.pulled_at FROM projects p
       LEFT JOIN (SELECT project_id, max(pulled_at) AS pulled_at FROM intake_state GROUP BY project_id) s ON s.project_id = p.id
      WHERE p.deploy_target LIKE '%"app-store"%' OR p.deploy_target LIKE '%"google-play"%'`,
  ).all<{ id: string; deploy_target: string; pulled_at: number | null }>()).results ?? [];
  const hourAgo = Math.floor(Date.now() / 1000) - 3600;
  for (const row of rows) {
    if (row.pulled_at && row.pulled_at > hourAgo) continue;
    for (const source of sourcesFor(readDeployTarget(row.deploy_target))) {
      await pullFeedback(env, row.id, source.id, post).catch((error) => console.error('feedback_pull_failed', row.id, String(error)));
    }
  }
}
