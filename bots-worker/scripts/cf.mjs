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

/** Render one SQLite literal for the no-parameter multi-statement D1 API path. */
export function sqlLiteral(value) {
  if (value === null || value === undefined) return "NULL";
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error("D1 batch: non-finite number parameter");
    return String(value);
  }
  if (typeof value === "boolean") return value ? "1" : "0";
  if (typeof value === "string") return `'${value.replaceAll("'", "''")}'`;
  throw new Error(`D1 batch: unsupported parameter type ${typeof value}`);
}

/**
 * D1's REST query endpoint accepts multiple SQL statements only without bound
 * parameters (code 7400 otherwise). Render the statements safely and send them
 * as one request; D1 runs them sequentially in one SQLite transaction, so a
 * failing assertion rolls every earlier write back.
 */
export function renderSqlBatch(statements) {
  const parts = statements.map((statement, statementIndex) => {
    const params = statement.params ?? [];
    let index = 0;
    let inString = false;
    let out = "";
    for (let pos = 0; pos < statement.sql.length; pos += 1) {
      const ch = statement.sql[pos];
      if (ch === "'") {
        if (inString && statement.sql[pos + 1] === "'") { out += "''"; pos += 1; continue; }
        inString = !inString;
        out += ch;
        continue;
      }
      if (ch === "?" && !inString) {
        if (index >= params.length) throw new Error(`D1 batch: too few parameters for statement ${statementIndex + 1}`);
        out += sqlLiteral(params[index++]);
      } else out += ch;
    }
    if (index !== params.length) throw new Error(`D1 batch: ${params.length} parameters for ${index} placeholders in statement ${statementIndex + 1}`);
    return out;
  });
  return `${parts.join(";\n")};`;
}

/** Execute multiple statements in one D1 transaction (D1 REST multi-statement path). */
export async function d1Batch(statements) {
  if (!Array.isArray(statements) || statements.length === 0) return [];
  const body = await api(`/accounts/${ACCOUNT}/d1/database/${D1_ID}/query`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ sql: renderSqlBatch(statements) }),
  });
  const results = body.result ?? [];
  if (results.length !== statements.length) throw new Error(`D1 batch returned ${results.length} results for ${statements.length} statements`);
  return results;
}
