/*
 * Phase 1 Track 1B — Scoped, Versioned Context Lifecycle (P7, G1–G4).
 *
 * Context items hold rules, knowledge, skills and policies at any scope
 * (tenant -> project -> artifact) with lifecycle:
 *
 *   proposed -> checked -> active -> retired
 *
 * Learning loops only ever propose (`status = 'proposed'`); runs read only
 * `active` items for their scope (G1), a deterministic conflict verifier
 * checks duplicates and contradiction hints (G2), and a human promotes items
 * into `active` (automatically retiring any superseded version). Legacy
 * `projects.house_rules` are surfaced as active `rule` items so v1 projects
 * work seamlessly without a parallel path.
 */
import { now, randomToken, type Env } from './shared.ts';
import { parseHouseRules } from './factory.ts';

export type ContextKind = 'rule' | 'knowledge' | 'skill' | 'policy';
export type ContextStatus = 'proposed' | 'checked' | 'active' | 'retired';
export type ContextSource = 'manual' | 'feedback' | 'automation' | 'template';

export interface ContextItem {
  id: string;
  tenantId: string;
  projectId: string | null;
  artifactId: string | null;
  kind: ContextKind;
  title: string;
  body: string;
  status: ContextStatus;
  version: number;
  supersedesId: string | null;
  source: ContextSource;
  createdBy: string | null;
  promotedBy: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface ContextConflict {
  itemId: string;
  reason: 'duplicate_body' | 'duplicate_title' | 'contradiction_hint';
  title: string;
}

export interface ContextCheckResult {
  pass: boolean;
  conflicts: ContextConflict[];
  evidence: string;
}

interface ContextRow {
  id: string;
  tenant_id: string;
  project_id: string | null;
  artifact_id: string | null;
  kind: ContextKind;
  title: string;
  body: string;
  status: ContextStatus;
  version: number;
  supersedes_id: string | null;
  source: ContextSource;
  created_by: string | null;
  promoted_by: string | null;
  created_at: number;
  updated_at: number;
}

type DbEnv = Pick<Env, 'DB'>;

const VALID_KINDS = new Set<ContextKind>(['rule', 'knowledge', 'skill', 'policy']);
const VALID_SOURCES = new Set<ContextSource>(['manual', 'feedback', 'automation', 'template']);
const MAX_TITLE = 200;
const MAX_BODY = 4000;

const NEGATIVE_RE = /\b(never|do not|don't|must not|mustn't|forbid|forbidden|prohibit|avoid)\b/i;
const POSITIVE_RE = /\b(always|must|require|required|ensure|prefer)\b/i;
const STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'into', 'when', 'where', 'have', 'will',
  'should', 'would', 'could', 'never', 'always', 'must', 'avoid', 'require', 'required', 'ensure',
  'prefer', 'forbid', 'forbidden', 'prohibit', 'every', 'only', 'make', 'sure', 'before', 'after',
  'about', 'their', 'there', 'they', 'them', 'your', 'ours', 'each', 'some', 'more', 'most',
]);

function toItem(row: ContextRow): ContextItem {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    projectId: row.project_id,
    artifactId: row.artifact_id,
    kind: row.kind,
    title: row.title,
    body: row.body,
    status: row.status,
    version: row.version,
    supersedesId: row.supersedes_id,
    source: row.source,
    createdBy: row.created_by,
    promotedBy: row.promoted_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function normalizeText(text: string): string {
  return text.toLowerCase().replace(/\s+/g, ' ').trim();
}

function keywords(text: string): Set<string> {
  const words = normalizeText(text)
    .replace(/[^a-z0-9\s_-]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 4 && !STOP_WORDS.has(w));
  return new Set(words);
}

function polarity(text: string): 'neg' | 'pos' | 'neutral' {
  if (NEGATIVE_RE.test(text)) return 'neg';
  if (POSITIVE_RE.test(text)) return 'pos';
  return 'neutral';
}

function hasContradictionHint(a: string, b: string): boolean {
  const pa = polarity(a);
  const pb = polarity(b);
  if (pa === 'neutral' || pb === 'neutral' || pa === pb) return false;
  const ka = keywords(a);
  const kb = keywords(b);
  let overlap = 0;
  for (const w of ka) {
    if (kb.has(w)) overlap += 1;
  }
  return overlap >= 2;
}

/**
 * Propose a new context item. Always starts in `proposed` so automated
 * learning loops can never silently rewrite active rules (G2).
 */
export async function proposeContext(
  env: DbEnv,
  input: {
    tenantId: string;
    projectId?: string | null;
    artifactId?: string | null;
    kind: ContextKind;
    title: string;
    body: string;
    source?: ContextSource;
    supersedesId?: string | null;
    createdBy?: string | null;
  },
): Promise<ContextItem> {
  if (!input.tenantId.trim()) throw new Error('tenant_id_required');
  if (!VALID_KINDS.has(input.kind)) throw new Error('invalid_context_kind');
  const source: ContextSource = input.source ?? 'manual';
  if (!VALID_SOURCES.has(source)) throw new Error('invalid_context_source');
  const title = input.title.trim();
  const body = input.body.trim();
  if (!title || title.length > MAX_TITLE) throw new Error('invalid_context_title');
  if (!body || body.length > MAX_BODY) throw new Error('invalid_context_body');

  let version = 1;
  let supersedesId: string | null = null;
  if (input.supersedesId) {
    const prior = await env.DB.prepare(
      `SELECT id, tenant_id, version FROM context_items WHERE id = ?`,
    )
      .bind(input.supersedesId)
      .first<{ id: string; tenant_id: string; version: number }>();
    if (!prior || prior.tenant_id !== input.tenantId) {
      throw new Error('invalid_supersedes_target');
    }
    version = prior.version + 1;
    supersedesId = prior.id;
  }

  const id = `ctx_${randomToken()}`;
  const t = now();
  await env.DB.prepare(
    `INSERT INTO context_items
       (id, tenant_id, project_id, artifact_id, kind, title, body, status, version, supersedes_id, source, created_by, promoted_by, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'proposed', ?, ?, ?, ?, NULL, ?, ?)`,
  )
    .bind(
      id,
      input.tenantId,
      input.projectId ?? null,
      input.artifactId ?? null,
      input.kind,
      title,
      body,
      version,
      supersedesId,
      source,
      input.createdBy ?? null,
      t,
      t,
    )
    .run();

  return {
    id,
    tenantId: input.tenantId,
    projectId: input.projectId ?? null,
    artifactId: input.artifactId ?? null,
    kind: input.kind,
    title,
    body,
    status: 'proposed',
    version,
    supersedesId,
    source,
    createdBy: input.createdBy ?? null,
    promotedBy: null,
    createdAt: t,
    updatedAt: t,
  };
}

/**
 * Deterministic conflict and duplicate verifier over active items in the same
 * (tenant, project, kind) scope. Transitions `proposed` -> `checked` on pass.
 */
export async function checkContextConflicts(env: DbEnv, contextId: string): Promise<ContextCheckResult> {
  const row = await env.DB.prepare(`SELECT * FROM context_items WHERE id = ?`)
    .bind(contextId)
    .first<ContextRow>();
  if (!row) throw new Error('context_not_found');

  const peers = await env.DB.prepare(
    `SELECT * FROM context_items
      WHERE tenant_id = ?
        AND ((project_id IS NULL AND ? IS NULL) OR project_id = ?)
        AND kind = ?
        AND status = 'active'
        AND id <> ?`,
  )
    .bind(row.tenant_id, row.project_id, row.project_id, row.kind, row.id)
    .all<ContextRow>();

  const normBody = normalizeText(row.body);
  const normTitle = normalizeText(row.title);
  const conflicts: ContextConflict[] = [];

  for (const peer of peers.results ?? []) {
    if (row.supersedes_id && peer.id === row.supersedes_id) continue;
    if (normalizeText(peer.body) === normBody) {
      conflicts.push({ itemId: peer.id, reason: 'duplicate_body', title: peer.title });
    } else if (normalizeText(peer.title) === normTitle) {
      conflicts.push({ itemId: peer.id, reason: 'duplicate_title', title: peer.title });
    } else if (hasContradictionHint(row.body, peer.body)) {
      conflicts.push({ itemId: peer.id, reason: 'contradiction_hint', title: peer.title });
    }
  }

  const pass = conflicts.length === 0;
  if (pass && row.status === 'proposed') {
    await env.DB.prepare(`UPDATE context_items SET status = 'checked', updated_at = ? WHERE id = ?`)
      .bind(now(), row.id)
      .run();
  }

  const evidence = pass
    ? `Checked against ${(peers.results ?? []).length} active ${row.kind} item(s); no conflicts found.`
    : `Found ${conflicts.length} conflict(s): ${conflicts.map((c) => `${c.reason} (${c.title})`).join('; ')}.`;

  return { pass, conflicts, evidence };
}

/**
 * Promote a checked context item to `active`. Automatically retires any
 * superseded item in the same transaction batch.
 */
export async function promoteContext(
  env: DbEnv,
  contextId: string,
  actorId: string,
  opts?: { forceFromProposed?: boolean },
): Promise<ContextItem> {
  const actor = actorId.trim();
  if (!actor) throw new Error('actor_required');
  const row = await env.DB.prepare(`SELECT * FROM context_items WHERE id = ?`)
    .bind(contextId)
    .first<ContextRow>();
  if (!row) throw new Error('context_not_found');

  const canPromote =
    row.status === 'checked' || (opts?.forceFromProposed === true && row.status === 'proposed');
  if (!canPromote) throw new Error(`cannot_promote_from_${row.status}`);

  const t = now();
  const stmts = [
    env.DB.prepare(
      `UPDATE context_items SET status = 'active', promoted_by = ?, updated_at = ? WHERE id = ?`,
    ).bind(actor, t, row.id),
  ];
  if (row.supersedes_id) {
    stmts.push(
      env.DB.prepare(
        `UPDATE context_items SET status = 'retired', updated_at = ? WHERE id = ? AND tenant_id = ?`,
      ).bind(t, row.supersedes_id, row.tenant_id),
    );
  }
  await env.DB.batch(stmts);
  return toItem({ ...row, status: 'active', promoted_by: actor, updated_at: t });
}

/** Retire an active/checked/proposed context item. */
export async function retireContext(env: DbEnv, contextId: string, actorId: string): Promise<boolean> {
  if (!actorId.trim()) throw new Error('actor_required');
  const res = await env.DB.prepare(
    `UPDATE context_items SET status = 'retired', updated_at = ? WHERE id = ? AND status <> 'retired'`,
  )
    .bind(now(), contextId)
    .run();
  return (res.meta.changes ?? 0) > 0;
}

/**
 * Return ONLY `active` context items for a scope, ordered broadest to narrowest
 * (tenant -> project -> artifact). Seamlessly reads legacy `projects.house_rules`
 * as synthetic active `rule` items unless disabled, deduplicated by body.
 */
export async function activeContextForScope(
  env: DbEnv,
  opts: {
    tenantId: string;
    projectId?: string | null;
    artifactId?: string | null;
    kind?: ContextKind;
    includeLegacyHouseRules?: boolean;
  },
): Promise<ContextItem[]> {
  const { results } = await env.DB.prepare(
    `SELECT * FROM context_items
      WHERE tenant_id = ?
        AND status = 'active'
        AND (? IS NULL OR kind = ?)
        AND (
          (project_id IS NULL AND artifact_id IS NULL)
          OR (? IS NOT NULL AND project_id = ? AND artifact_id IS NULL)
          OR (? IS NOT NULL AND artifact_id = ?)
        )
      ORDER BY
        CASE
          WHEN project_id IS NULL AND artifact_id IS NULL THEN 0
          WHEN artifact_id IS NULL THEN 1
          ELSE 2
        END ASC,
        created_at ASC`,
  )
    .bind(
      opts.tenantId,
      opts.kind ?? null,
      opts.kind ?? null,
      opts.projectId ?? null,
      opts.projectId ?? null,
      opts.artifactId ?? null,
      opts.artifactId ?? null,
    )
    .all<ContextRow>();

  const items = (results ?? []).map(toItem);

  const includeLegacy = opts.includeLegacyHouseRules !== false;
  if (includeLegacy && opts.projectId && (!opts.kind || opts.kind === 'rule')) {
    const proj = await env.DB.prepare(`SELECT house_rules, created_at FROM projects WHERE id = ?`)
      .bind(opts.projectId)
      .first<{ house_rules: string; created_at: number }>();
    if (proj) {
      const seenBodies = new Set(items.filter((i) => i.kind === 'rule').map((i) => normalizeText(i.body)));
      const legacyRules = parseHouseRules(proj.house_rules);
      legacyRules.forEach((rule, idx) => {
        const key = normalizeText(rule);
        if (seenBodies.has(key)) return;
        seenBodies.add(key);
        items.push({
          id: `legacy_rule_${idx}`,
          tenantId: opts.tenantId,
          projectId: opts.projectId!,
          artifactId: null,
          kind: 'rule',
          title: rule.slice(0, 80),
          body: rule,
          status: 'active',
          version: 1,
          supersedesId: null,
          source: 'manual',
          createdBy: null,
          promotedBy: null,
          createdAt: proj.created_at,
          updatedAt: proj.created_at,
        });
      });
    }
  }

  return items;
}

/** Record which active context items influenced a run (G4). Ignores synthetic legacy IDs. */
export async function recordContextUsage(
  env: DbEnv,
  contextIds: string[],
  runId: number,
  usedAt = now(),
): Promise<number> {
  const realIds = [...new Set(contextIds.filter((id) => id && !id.startsWith('legacy_rule_')))];
  if (!realIds.length) return 0;
  await env.DB.batch(
    realIds.map((id) =>
      env.DB.prepare(`INSERT INTO context_usage (context_id, run_id, used_at) VALUES (?, ?, ?)`)
        .bind(id, runId, usedAt),
    ),
  );
  return realIds.length;
}

/** Active items created before `unusedSinceUnix` that have not influenced any run since then (G4). */
export async function staleContextItems(
  env: DbEnv,
  tenantId: string,
  unusedSinceUnix: number,
): Promise<ContextItem[]> {
  const { results } = await env.DB.prepare(
    `SELECT c.* FROM context_items c
      WHERE c.tenant_id = ?
        AND c.status = 'active'
        AND c.created_at < ?
        AND NOT EXISTS (
          SELECT 1 FROM context_usage u
           WHERE u.context_id = c.id AND u.used_at >= ?
        )
      ORDER BY c.created_at ASC`,
  )
    .bind(tenantId, unusedSinceUnix, unusedSinceUnix)
    .all<ContextRow>();
  return (results ?? []).map(toItem);
}
