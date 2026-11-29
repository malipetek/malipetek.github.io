/*
 * Per-node and per-run authentication for the /node/* fleet API (Phase 0,
 * Track 0D; schema in migrations/0051_node_auth.sql).
 *
 * Three token kinds resolve to a NodeAuth:
 *
 *   ntk_  node_tokens — one credential per machine, revocable, optionally
 *         scoped to project ids; assertNodeIdentity binds it to its node_id
 *         so a stolen token cannot claim to be another node.
 *   rtk_  run_tokens — ephemeral, minted per claimed run; authenticates only
 *         while the run is still 'running' and the TTL holds, and only for
 *         that run, that node and that project.
 *   (no prefix) — the legacy shared RUNNER_TOKEN, still accepted until
 *         DISABLE_LEGACY_RUNNER_TOKEN=1; it keeps the old "any node, any
 *         project" power so existing nodes keep working during migration.
 *
 * Only SHA-256 hashes are stored; the raw token is returned once at mint.
 */
import { encoder, now, randomToken, sha256, type Env } from './shared.ts';

export type NodeAuth =
  | { kind: 'run'; runId: number; nodeId: string; projectId: string | null; scopes: string[] }
  | { kind: 'node'; tokenId: string; nodeId: string; allowedProjectIds: string[] | null; scopes: string[] }
  | { kind: 'legacy'; nodeId: null; allowedProjectIds: null; scopes: string[] };

/** The env slice this module needs (kept narrow so tests can fake it). */
type NodeAuthEnv = Pick<Env, 'DB' | 'RUNNER_TOKEN' | 'DISABLE_LEGACY_RUNNER_TOKEN'>;

/** Prefixes let a caller (and a leaked-secret scanner) tell the kinds apart. */
export const NODE_TOKEN_PREFIX = 'ntk_';
export const RUN_TOKEN_PREFIX = 'rtk_';

const normalizeNodeId = (nodeId: string): string => nodeId.trim().toLowerCase();

/** Constant-time string compare via HMAC digests of both sides. */
async function sameSecret(a: string, b: string): Promise<boolean> {
  const key = await crypto.subtle.importKey(
    'raw',
    crypto.getRandomValues(new Uint8Array(32)),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const [x, y] = await Promise.all([
    crypto.subtle.sign('HMAC', key, encoder.encode(a)),
    crypto.subtle.sign('HMAC', key, encoder.encode(b)),
  ]);
  const ua = new Uint8Array(x);
  const ub = new Uint8Array(y);
  let diff = 0;
  for (let i = 0; i < ua.length; i += 1) diff |= ua[i] ^ ub[i];
  return diff === 0;
}

/**
 * allowed_project_ids is authorization data, so it fails closed: a malformed
 * value reads as "no projects" ([]), never as "all projects" (null).
 */
function parseProjectIds(raw: string | null): string[] | null {
  if (raw == null) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((v): v is string => typeof v === 'string');
  } catch {
    return [];
  }
}

function parseScopes(raw: string | null): string[] {
  if (raw == null) return ['node'];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return ['node'];
    return parsed.filter((v): v is string => typeof v === 'string');
  } catch {
    return ['node'];
  }
}

/**
 * Mint a node credential. The raw `ntk_…` token is returned once; only its
 * SHA-256 hash is stored. nodeId is normalized so case and stray space never
 * fork one machine into two identities.
 */
export interface NodeTokenRecord {
  id: string;
  nodeId: string;
  tenantId: string | null;
  projectIds: string[] | null;
  label: string | null;
  createdAt: number;
  lastUsedAt: number | null;
  expiresAt: number | null;
  revokedAt: number | null;
}

type NodeTokenRow = {
  id: string;
  node_id: string;
  tenant_id: string | null;
  allowed_project_ids: string | null;
  label: string | null;
  created_at: number;
  last_used_at: number | null;
  expires_at: number | null;
  revoked_at: number | null;
};

function nodeTokenRecord(row: NodeTokenRow): NodeTokenRecord {
  return {
    id: row.id,
    nodeId: row.node_id,
    tenantId: row.tenant_id,
    projectIds: parseProjectIds(row.allowed_project_ids),
    label: row.label,
    createdAt: row.created_at,
    lastUsedAt: row.last_used_at,
    expiresAt: row.expires_at,
    revokedAt: row.revoked_at,
  };
}

export async function mintNodeToken(
  env: NodeAuthEnv,
  opts: {
    nodeId: string;
    tenantId?: string | null;
    projectIds?: string[] | null;
    label?: string | null;
    expiresAt?: number | null;
    allowedProjectIds?: string[] | null;
    scopes?: string[];
    expiresInSeconds?: number | null;
    createdBy?: string | null;
  },
): Promise<{
  id: string;
  token: string;
  nodeId: string;
  tenantId: string | null;
  projectIds: string[] | null;
  allowedProjectIds: string[] | null;
  label: string | null;
  createdAt: number;
  expiresAt: number | null;
}> {
  const nodeId = normalizeNodeId(opts.nodeId);
  if (!nodeId) throw new Error('node_id_required');
  const id = `nt_${randomToken()}`;
  const token = `${NODE_TOKEN_PREFIX}${randomToken()}`;
  const projectIds = opts.projectIds ?? opts.allowedProjectIds ?? null;
  const tenantId = opts.tenantId?.trim() || null;
  const label = opts.label?.trim() || null;
  const expiresAt = opts.expiresAt ?? (opts.expiresInSeconds == null ? null : now() + opts.expiresInSeconds);
  const createdAt = now();
  await env.DB.prepare(
    `INSERT INTO node_tokens
       (id, node_id, token_hash, tenant_id, allowed_project_ids, label, scopes, created_by, expires_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      id,
      nodeId,
      await sha256(token),
      tenantId,
      projectIds === null ? null : JSON.stringify(projectIds),
      label,
      JSON.stringify(opts.scopes ?? ['node']),
      opts.createdBy ?? null,
      expiresAt,
      createdAt,
    )
    .run();
  return {
    id,
    token,
    nodeId,
    tenantId,
    projectIds,
    allowedProjectIds: projectIds,
    label,
    createdAt,
    expiresAt,
  };
}

/** List every token minted for one node, newest first, with hashes omitted. */
export async function listNodeTokens(env: NodeAuthEnv, nodeId: string): Promise<NodeTokenRecord[]> {
  const normalized = normalizeNodeId(nodeId);
  const { results } = await env.DB.prepare(
    `SELECT id, node_id, tenant_id, allowed_project_ids, label, created_at, last_used_at, expires_at, revoked_at
       FROM node_tokens WHERE node_id = ? ORDER BY created_at DESC`,
  )
    .bind(normalized)
    .all<NodeTokenRow>();
  return (results ?? []).map(nodeTokenRecord);
}

/** Revoke one node credential by its row id. True when a live token died. */
export async function revokeNodeToken(env: NodeAuthEnv, tokenId: string, nodeId?: string): Promise<boolean> {
  const sql = nodeId
    ? `UPDATE node_tokens SET revoked_at = ? WHERE id = ? AND node_id = ? AND revoked_at IS NULL`
    : `UPDATE node_tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL`;
  const params = nodeId ? [now(), tokenId, normalizeNodeId(nodeId)] : [now(), tokenId];
  const result = await env.DB.prepare(sql).bind(...params).run();
  return (result.meta.changes ?? 0) > 0;
}

/**
 * Mint an ephemeral credential for one run on one node (default TTL 30 min).
 * authenticateNode additionally requires the run to still be 'running', so a
 * run token dies with its run even before the TTL lapses.
 */
export async function mintRunToken(
  env: NodeAuthEnv,
  opts: { runId: number; nodeId: string; projectId: string | null; ttlSeconds?: number },
): Promise<{ token: string; runId: number; nodeId: string; projectId: string | null; expiresAt: number }> {
  const nodeId = normalizeNodeId(opts.nodeId);
  if (!nodeId) throw new Error('node_id_required');
  const token = `${RUN_TOKEN_PREFIX}${randomToken()}`;
  const expiresAt = now() + (opts.ttlSeconds ?? 1800);
  await env.DB.prepare(
    `INSERT INTO run_tokens (token_hash, run_id, node_id, project_id, expires_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  )
    .bind(await sha256(token), opts.runId, nodeId, opts.projectId, expiresAt, now())
    .run();
  return { token, runId: opts.runId, nodeId, projectId: opts.projectId, expiresAt };
}

/** Revoke every still-active token minted for a run. Returns how many died. */
export async function revokeRunTokens(env: NodeAuthEnv, runId: number): Promise<number> {
  const result = await env.DB.prepare(
    `UPDATE run_tokens SET revoked_at = ? WHERE run_id = ? AND revoked_at IS NULL`,
  )
    .bind(now(), runId)
    .run();
  return result.meta.changes ?? 0;
}

/**
 * Resolve a bearer token to a NodeAuth, or null. Order matters: the rtk_/ntk_
 * prefixes route to their tables first; anything else falls through to the
 * legacy shared RUNNER_TOKEN, which keeps working until
 * DISABLE_LEGACY_RUNNER_TOKEN=1.
 */
export async function authenticateNode(
  env: NodeAuthEnv,
  bearerToken: string | null | undefined,
): Promise<NodeAuth | null> {
  const token = (bearerToken ?? '').trim();
  if (!token || token.length > 200) return null;
  const t = now();
  const hash = await sha256(token);

  if (token.startsWith(RUN_TOKEN_PREFIX)) {
    const row = await env.DB.prepare(
      `SELECT rt.run_id, rt.node_id, rt.project_id
         FROM run_tokens rt JOIN ticket_runs r ON r.id = rt.run_id
        WHERE rt.token_hash = ? AND rt.revoked_at IS NULL AND rt.expires_at > ? AND r.status = 'running'`,
    )
      .bind(hash, t)
      .first<{ run_id: number; node_id: string; project_id: string | null }>();
    if (!row) return null;
    return { kind: 'run', runId: row.run_id, nodeId: row.node_id, projectId: row.project_id, scopes: ['run'] };
  }

  if (token.startsWith(NODE_TOKEN_PREFIX)) {
    const row = await env.DB.prepare(
      `SELECT id, node_id, allowed_project_ids, scopes
         FROM node_tokens
        WHERE token_hash = ? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)`,
    )
      .bind(hash, t)
      .first<{ id: string; node_id: string; allowed_project_ids: string | null; scopes: string | null }>();
    if (!row) return null;
    // Best-effort bookkeeping; a failed touch must never fail the auth.
    await env.DB.prepare(`UPDATE node_tokens SET last_used_at = ? WHERE id = ?`)
      .bind(t, row.id)
      .run()
      .catch(() => {});
    return {
      kind: 'node',
      tokenId: row.id,
      nodeId: row.node_id,
      allowedProjectIds: parseProjectIds(row.allowed_project_ids),
      scopes: parseScopes(row.scopes),
    };
  }

  if (
    env.DISABLE_LEGACY_RUNNER_TOKEN !== '1' &&
    env.RUNNER_TOKEN &&
    (await sameSecret(token, env.RUNNER_TOKEN))
  ) {
    // The shared token could do everything before, so it keeps both scopes.
    return { kind: 'legacy', nodeId: null, allowedProjectIds: null, scopes: ['node', 'run'] };
  }
  return null;
}

/**
 * Whether the caller may speak as `claimedNodeId`. Node and run tokens are
 * bound to the node they were minted for — a token for mac-a can never claim
 * to be mac-b. The legacy token predates per-node identity, so any non-empty
 * claim is accepted for backward compatibility.
 */
export function assertNodeIdentity(auth: NodeAuth, claimedNodeId: string | null | undefined): boolean {
  const claimed = normalizeNodeId(claimedNodeId ?? '');
  if (auth.kind === 'legacy') return claimed !== '';
  return claimed === auth.nodeId;
}

/**
 * Tenant scoping: whether this credential may see/act on `projectId`.
 * Legacy sees everything; a run token sees only its own run's project; a node
 * token sees everything when unscoped (allowedProjectIds null) or only the
 * listed projects otherwise.
 */
export function assertProjectAccess(auth: NodeAuth, projectId: string | null | undefined): boolean {
  if (auth.kind === 'legacy') return true;
  if (auth.kind === 'run') return auth.projectId !== null && auth.projectId === projectId;
  return auth.allowedProjectIds === null || (projectId != null && auth.allowedProjectIds.includes(projectId));
}

/**
 * Run-scoped endpoints (result, bundle, session, credentials): the caller
 * must own the node claim, and a run token must also own this exact run.
 */
export function assertRunAccess(auth: NodeAuth, runId: number, nodeId: string | null | undefined): boolean {
  if (!assertNodeIdentity(auth, nodeId)) return false;
  return auth.kind !== 'run' || auth.runId === runId;
}

/** Project lists a scoped node never sees cross-tenant rows in. */
export function filterProjectsForAuth<T extends { id: string }>(auth: NodeAuth, projects: T[]): T[] {
  return projects.filter((p) => assertProjectAccess(auth, p.id));
}
