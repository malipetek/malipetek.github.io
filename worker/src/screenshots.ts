/*
 * Before/after pictures of a hosted site's preview.
 *
 * A node captures the preview as it was when it took the job, and again after
 * it deployed the change. The bytes live in R2 (never D1), and the admin page
 * gets a short-lived signed URL — an <img> cannot send the portal session
 * header, and a preview may be private to the client.
 */
import { encoder, now, toBase64Url, type Env } from './shared.ts';

/** One screenshot, as the node sends it (base64 PNG). */
export interface ShotInput {
  png?: unknown;
  url?: unknown;
}

export interface Shot {
  bytes: Uint8Array;
  url: string;
}

export interface ScreenshotRow {
  run_id: number;
  kind: 'before' | 'after';
  page_url: string | null;
  created_at: number;
}

const MAX_SHOT_BYTES = 3_000_000;
const SHOT_TTL_SECONDS = 60 * 60;

const keyOf = (ticketId: number, runId: number, kind: string) => `screenshots/tickets/${ticketId}/run-${runId}-${kind}.png`;

/** A base64 PNG within bounds, or null. */
export function cleanShot(value: unknown): Shot | null {
  if (!value || typeof value !== 'object') return null;
  const raw = value as ShotInput;
  if (typeof raw.png !== 'string' || raw.png.length < 100) return null;
  if (!/^[A-Za-z0-9+/=\r\n]+$/.test(raw.png)) return null;
  let bytes: Uint8Array;
  try {
    bytes = Uint8Array.from(atob(raw.png.replace(/[\r\n]/g, '')), (ch) => ch.charCodeAt(0));
  } catch {
    return null;
  }
  if (bytes.length < 100 || bytes.length > MAX_SHOT_BYTES) return null;
  // PNG magic: anything else is not a screenshot.
  if (bytes[0] !== 0x89 || bytes[1] !== 0x50 || bytes[2] !== 0x4e || bytes[3] !== 0x47) return null;
  const url = typeof raw.url === 'string' ? raw.url.trim().slice(0, 500) : '';
  return { bytes, url };
}

/** Store the pictures a node sent for one run. Returns the kinds saved. */
export async function saveScreenshots(
  env: Env,
  ticketId: number,
  runId: number,
  body: { before?: unknown; after?: unknown },
): Promise<string[]> {
  if (!env.FILES) return [];
  const saved: string[] = [];
  for (const kind of ['before', 'after'] as const) {
    const shot = cleanShot(body?.[kind]);
    if (!shot) continue;
    await env.FILES.put(keyOf(ticketId, runId, kind), shot.bytes, {
      httpMetadata: { contentType: 'image/png' },
    });
    await env.DB.prepare(
      `INSERT INTO run_screenshots (run_id, ticket_id, kind, r2_key, page_url, created_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(run_id, kind) DO UPDATE SET r2_key = excluded.r2_key, page_url = excluded.page_url,
         created_at = excluded.created_at`,
    )
      .bind(runId, ticketId, kind, keyOf(ticketId, runId, kind), shot.url || null, now())
      .run();
    saved.push(kind);
  }
  return saved;
}

/* ——————————————————————— signed image URLs ——————————————————————— */

const shotSecret = (env: Env) => env.SESSION_SECRET || env.OPENROUTER_API_KEY || 'insecure-dev-secret';

async function sign(env: Env, payload: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', encoder.encode(shotSecret(env)), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const signature = await crypto.subtle.sign('HMAC', key, encoder.encode(payload));
  return toBase64Url(new Uint8Array(signature));
}

/** A token for `<img src>`: valid for an hour, tied to one run and one side. */
export async function shotToken(env: Env, runId: number, kind: string, ttlSeconds = SHOT_TTL_SECONDS): Promise<string> {
  const exp = now() + ttlSeconds;
  return `${exp}.${await sign(env, `${runId}|${kind}|${exp}`)}`;
}

export async function verifyShotToken(env: Env, runId: number, kind: string, token: string): Promise<boolean> {
  const [expiry, signature] = token.split('.');
  if (!expiry || !signature || Number(expiry) < now()) return false;
  const expected = await sign(env, `${runId}|${kind}|${expiry}`);
  // Constant-time: emailed links live a month, so do not leak the signature by timing.
  if (signature.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i += 1) diff |= signature.charCodeAt(i) ^ expected.charCodeAt(i);
  return diff === 0;
}

interface ProjectShotRow {
  project_id: string;
  run_id: number;
  page_url: string | null;
  created_at: number;
}

/** Newest finished-site picture per project, in one query, with ready-to-use URLs. */
export async function latestShotsByProject(
  env: Env,
  projectIds: string[],
  siteUrl: string,
): Promise<Map<string, { url: string; pageUrl: string | null; createdAt: number; runId: number }>> {
  const shots = new Map<string, { url: string; pageUrl: string | null; createdAt: number; runId: number }>();
  const ids = [...new Set(projectIds.filter(Boolean))];
  if (!env.FILES || ids.length === 0) return shots;
  const { results } = await env.DB.prepare(
    `SELECT project_id, run_id, page_url, created_at FROM (
       SELECT t.project_id, rs.run_id, rs.page_url, rs.created_at,
              ROW_NUMBER() OVER (PARTITION BY t.project_id ORDER BY rs.created_at DESC, rs.run_id DESC) AS n
         FROM run_screenshots rs JOIN tickets t ON t.id = rs.ticket_id
        WHERE rs.kind = 'after' AND t.project_id IN (${ids.map(() => '?').join(',')})
     ) WHERE n = 1`,
  )
    .bind(...ids)
    .all<ProjectShotRow>();
  await Promise.all(
    (results ?? []).map(async (row) => {
      shots.set(row.project_id, {
        runId: row.run_id,
        pageUrl: row.page_url,
        createdAt: row.created_at,
        url: `${siteUrl}/api/shot/${row.run_id}/after?t=${await shotToken(env, row.run_id, 'after')}`,
      });
    }),
  );
  return shots;
}

/** Every picture on a ticket, newest run first, with a ready-to-use URL. */
export async function screenshotsFor(env: Env, ticketId: number, siteUrl: string) {
  const { results } = await env.DB.prepare(
    'SELECT run_id, kind, page_url, created_at FROM run_screenshots WHERE ticket_id = ? ORDER BY run_id DESC, kind',
  )
    .bind(ticketId)
    .all<ScreenshotRow>();
  return Promise.all(
    (results ?? []).map(async (row) => ({
      runId: row.run_id,
      kind: row.kind,
      pageUrl: row.page_url,
      createdAt: row.created_at,
      url: `${siteUrl}/api/shot/${row.run_id}/${row.kind}?t=${await shotToken(env, row.run_id, row.kind)}`,
    })),
  );
}

/** The bytes for one signed image request. */
export async function screenshotResponse(env: Env, runId: number, kind: string): Promise<Response | null> {
  if (!env.FILES || (kind !== 'before' && kind !== 'after')) return null;
  const row = await env.DB.prepare('SELECT r2_key FROM run_screenshots WHERE run_id = ? AND kind = ?')
    .bind(runId, kind)
    .first<{ r2_key: string }>();
  if (!row) return null;
  const object = await env.FILES.get(row.r2_key);
  if (!object) return null;
  return new Response(object.body, {
    headers: {
      'content-type': 'image/png',
      'content-length': String(object.size),
      'cache-control': 'private, max-age=300',
      'x-content-type-options': 'nosniff',
    },
  });
}

/** An emailed picture stays readable for a month: mail is opened long after it is sent. */
export const EMAIL_SHOT_TTL_SECONDS = 30 * 24 * 60 * 60;

export interface EmailShot {
  url: string;
  pageUrl: string | null;
}

/**
 * The newest run's before/after pictures of a ticket, with month-long signed
 * URLs for an email. `after` is null when that run has none: an email never
 * shows only the "before".
 */
export async function changeShotsForEmail(
  env: Env,
  ticketId: number,
  siteUrl: string,
): Promise<{ before: EmailShot | null; after: EmailShot | null }> {
  if (!env.FILES) return { before: null, after: null };
  const { results } = await env.DB.prepare(
    `SELECT run_id, kind, page_url FROM run_screenshots
      WHERE ticket_id = ? AND run_id = (SELECT MAX(run_id) FROM run_screenshots WHERE ticket_id = ? AND kind = 'after')`,
  )
    .bind(ticketId, ticketId)
    .all<{ run_id: number; kind: 'before' | 'after'; page_url: string | null }>();
  const pick = async (kind: 'before' | 'after'): Promise<EmailShot | null> => {
    const row = (results ?? []).find((r) => r.kind === kind);
    if (!row) return null;
    const token = await shotToken(env, row.run_id, kind, EMAIL_SHOT_TTL_SECONDS);
    return { url: `${siteUrl}/api/shot/${row.run_id}/${kind}?t=${token}`, pageUrl: row.page_url };
  };
  const after = await pick('after');
  return { before: after ? await pick('before') : null, after };
}

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const htmlText = (text: string) =>
  esc(text)
    .replace(/https?:\/\/[^\s<]+[^\s<.,;:!?)]/g, (url) => `<a href="${url}" style="color:#16140f">${url}</a>`)
    .replace(/\n/g, '<br>\n');

/**
 * A ticket email with what changed, as people recognize it: the page before
 * and after (or after alone), at most 600 px wide, alt text saying the same in
 * words. Plain text stays the source; this only adds the picture.
 */
export function changeEmailHtml(
  text: string,
  shots: { before: EmailShot | null; after: EmailShot | null },
  labels: { before: string; after: string; alt: string },
): string | undefined {
  if (!shots.after) return undefined;
  const img = (shot: EmailShot, alt: string, width: number) =>
    `<img src="${esc(shot.url)}" width="${width}" alt="${esc(alt)}" style="display:block;width:100%;max-width:${width}px;height:auto;border:1px solid #d9d4c7;border-radius:6px">`;
  const caption = (label: string) => `<div style="font-size:12px;color:#6b665d;margin:0 0 6px">${esc(label)}</div>`;
  const picture = shots.before
    ? `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:600px;border-collapse:collapse"><tr>` +
      `<td width="50%" valign="top" style="padding:0 6px 0 0">${caption(labels.before)}${img(shots.before, `${labels.alt} (${labels.before})`, 294)}</td>` +
      `<td width="50%" valign="top" style="padding:0 0 0 6px">${caption(labels.after)}${img(shots.after, `${labels.alt} (${labels.after})`, 294)}</td>` +
      `</tr></table>`
    : `${caption(labels.after)}${img(shots.after, labels.alt, 600)}`;
  return [
    '<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"></head>',
    '<body style="margin:0;padding:0">',
    `<div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;font-size:15px;line-height:1.5;color:#16140f;max-width:600px">`,
    `<div style="margin:0 0 16px">${htmlText(text)}</div>`,
    `<div style="margin:0 0 16px">${picture}</div>`,
    '</div></body></html>',
  ].join('\n');
}

export interface StripCell {
  title: string;
  url: string;
}

/**
 * What shipped on a project in a window, as pictures: for each ticket done
 * since `sinceSec`, its newest run's "after" capture (month-long URL), newest
 * first, at most `limit`. Tickets without a capture stay text in the email.
 */
export async function shippedShotsForEmail(
  env: Env,
  projectId: string,
  sinceSec: number,
  siteUrl: string,
  limit = 4,
): Promise<StripCell[]> {
  if (!env.FILES) return [];
  const { results } = await env.DB.prepare(
    `SELECT t.title, rs.run_id FROM tickets t
       JOIN run_screenshots rs ON rs.ticket_id = t.id AND rs.kind = 'after'
      WHERE t.project_id = ? AND t.status = 'done' AND t.updated_at >= ?
        AND rs.run_id = (SELECT MAX(run_id) FROM run_screenshots WHERE ticket_id = t.id AND kind = 'after')
      ORDER BY t.updated_at DESC LIMIT ?`,
  )
    .bind(projectId, sinceSec, limit)
    .all<{ title: string; run_id: number }>();
  return Promise.all(
    (results ?? []).map(async (row) => ({
      title: row.title,
      url: `${siteUrl}/api/shot/${row.run_id}/after?t=${await shotToken(env, row.run_id, 'after', EMAIL_SHOT_TTL_SECONDS)}`,
    })),
  );
}

/**
 * A digest email with what shipped as a strip: 2 to 4 small "after" pictures
 * with their titles (readable at 140 px), one picture full width when only one
 * shipped with a capture, and no picture when none did.
 */
export function stripEmailHtml(text: string, cells: StripCell[], alt: (title: string) => string): string | undefined {
  if (!cells.length) return undefined;
  const img = (cell: StripCell, width: number) =>
    `<img src="${esc(cell.url)}" width="${width}" alt="${esc(alt(cell.title))}" style="display:block;width:100%;max-width:${width}px;height:auto;border:1px solid #d9d4c7;border-radius:6px">`;
  const title = (cell: StripCell) => `<div style="font-size:12px;color:#16140f;margin:6px 0 0">${esc(cell.title)}</div>`;
  const shown = cells.slice(0, 4);
  const picture =
    shown.length === 1
      ? `${img(shown[0], 600)}${title(shown[0])}`
      : `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:600px;border-collapse:collapse"><tr>${shown
          .map((cell) => `<td width="${Math.floor(100 / shown.length)}%" valign="top" style="padding:0 4px">${img(cell, 140)}${title(cell)}</td>`)
          .join('')}</tr></table>`;
  return [
    '<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"></head>',
    '<body style="margin:0;padding:0">',
    `<div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;font-size:15px;line-height:1.5;color:#16140f;max-width:600px">`,
    `<div style="margin:0 0 16px">${htmlText(text)}</div>`,
    `<div style="margin:0 0 16px">${picture}</div>`,
    '</div></body></html>',
  ].join('\n');
}
