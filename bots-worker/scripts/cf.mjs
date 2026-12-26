/**
 * Thin Cloudflare API helpers for the bots deploy script.
 *
 *   CF_API_TOKEN   required — a Cloudflare API token/OAuth token with D1 Edit,
 *                  R2 Workers Scripts write scope (wrangler's own login works too
 *                  if exported as CLOUDFLARE_API_TOKEN).
 *   CF_ACCOUNT_ID  optional — defaults to the account in wrangler.jsonc.
 *
 * The account id and D1 id are public identifiers (already in wrangler.jsonc).
 */
export const ACCOUNT = process.env.CF_ACCOUNT_ID || "a60af2542282e283101650bebed42dcf";
export const D1_ID = process.env.CF_D1_ID || "d659e9f0-75fb-4b7a-8611-ca10b0218189";
export const BUCKET = process.env.CF_R2_BUCKET || "malipetek-sites";

export const token = process.env.CF_API_TOKEN || process.env.CLOUDFLARE_API_TOKEN;

function requireToken() {
  if (!token) throw new Error("CF_API_TOKEN (or CLOUDFLARE_API_TOKEN) is not set");
}

export async function api(path, init = {}) {
  requireToken();
  const response = await fetch(`https://api.cloudflare.com/client/v4${path}`, {
    ...init,
    headers: { authorization: `Bearer ${token}`, ...(init.headers || {}) },
  });
  const text = await response.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    body = { raw: text };
  }
  if (!response.ok || body.success === false) {
    const detail = Array.isArray(body.errors) ? body.errors.map((e) => `${e.code}: ${e.message}`).join("; ") : text.slice(0, 500);
    throw new Error(`Cloudflare API ${init.method || "GET"} ${path}: HTTP ${response.status} — ${detail}`);
  }
  return body;
}

export async function d1(sql, params = []) {
  const body = await api(`/accounts/${ACCOUNT}/d1/database/${D1_ID}/query`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ sql, params }),
  });
  const result = body.result?.[0] ?? {};
  return { results: result.results ?? [], meta: result.meta ?? {} };
}

export async function r2Put(key, body, contentType) {
  const response = await fetch(`https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}/r2/buckets/${BUCKET}/objects/${key}`, {
    method: "PUT",
    headers: { authorization: `Bearer ${token}`, "content-type": contentType || "application/octet-stream" },
    body,
  });
  if (!response.ok) throw new Error(`R2 PUT ${key}: HTTP ${response.status} ${(await response.text()).slice(0, 200)}`);
  return response.json();
}

export async function r2GetText(key) {
  const response = await fetch(`https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}/r2/buckets/${BUCKET}/objects/${key}`, {
    headers: { authorization: `Bearer ${token}` },
  });
  return response.ok ? await response.text() : null;
}

export async function r2Exists(key) {
  const response = await fetch(`https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}/r2/buckets/${BUCKET}/objects/${key}`, {
    headers: { authorization: `Bearer ${token}` },
  });
  if (response.status === 404) return false;
  if (!response.ok) throw new Error(`R2 GET ${key}: HTTP ${response.status} ${(await response.text()).slice(0, 200)}`);
  await response.arrayBuffer(); // release the body; we only need existence here
  return true;
}
