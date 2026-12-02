/**
 * Grants: capability-style permissions a caller delegates to a tool/agent.
 *
 * A grant says: "this op pattern may run against these resources with this
 * effect." Effects are an ordered capability ladder:
 *
 *   read < write-internal < write-external
 *
 * write-external is the dangerous one: it can push data off-platform
 * (email out, webhook, third-party API call). D5 enforcement below strips it
 * deterministically the moment a session is tainted by untrusted or
 * restricted input — no model judgement involved.
 */

export type GrantEffect = 'read' | 'write-internal' | 'write-external';
export type TrustTier = 'trusted' | 'untrusted';

export interface Grant {
  /** e.g. 'kb.read', 'kb.*', '*' */
  opPattern: string;
  /** e.g. 'project:42', 'project:*', '*' */
  resourceSelector: string;
  effect: GrantEffect;
  /** Source tier of the grant itself; defaults to 'trusted' when absent. */
  trustTier?: TrustTier;
}

/** Taint state of the current session/request, evaluated deterministically. */
export interface TaintState {
  /** Untrusted (external/attacker-influenced) content was ingested. */
  ingestedUntrusted: boolean;
  /** Restricted resources (data the caller can't re-share) were read. */
  readRestricted: boolean;
}

const EFFECT_ORDER: Record<GrantEffect, number> = {
  read: 0,
  'write-internal': 1,
  'write-external': 2,
};

/**
 * Glob-ish matcher: '*' matches anything; a trailing '*' is a prefix wildcard
 * ('kb.*' matches 'kb.read', 'project:*' matches 'project:42'); otherwise the
 * pattern must equal the value. Deterministic, no regex.
 */
export function matchesSelector(pattern: string, value: string): boolean {
  if (pattern === '*') return true;
  if (pattern.endsWith('*')) return value.startsWith(pattern.slice(0, -1));
  return pattern === value;
}

function covers(g: Grant, op: string, resource: string, effect: GrantEffect): boolean {
  return (
    matchesSelector(g.opPattern, op) &&
    matchesSelector(g.resourceSelector, resource) &&
    EFFECT_ORDER[g.effect] >= EFFECT_ORDER[effect]
  );
}

/** True when any grant covers (op, resource) at `effect` (default 'read'). */
export function hasGrant(
  grants: Grant[],
  op: string,
  resource: string,
  effect: GrantEffect = 'read',
): boolean {
  return grants.some((g) => covers(g, op, resource, effect));
}

/**
 * Narrow two selectors to their overlap, when the overlap is expressible as a
 * single selector. 'project:*' ∩ 'project:42' → 'project:42'; 'kb.*' ∩
 * 'kb.read' → 'kb.read'. Returns null when neither direction matches (the
 * overlap may still be non-empty — e.g. 'a.c*' ∩ 'a.b*' — but a single
 * selector can't express it, so the pair is dropped: conservative deny).
 */
function narrowSelector(a: string, b: string): string | null {
  if (matchesSelector(a, b)) return b;
  if (matchesSelector(b, a)) return a;
  return null;
}

/**
 * Intersect what a tool is allowed to do with what the caller delegated.
 * A tool grant survives only where a caller grant covers the same op/resource
 * shape at an equal-or-higher effect; the surviving grant keeps the tool's
 * (narrower) effect and the narrower selectors. Grants from an 'untrusted'
 * caller are dropped entirely — tainted input cannot mint permissions.
 */
export function intersectGrants(toolGrants: Grant[], callerGrants: Grant[]): Grant[] {
  const delegated = callerGrants.filter((g) => g.trustTier !== 'untrusted');
  const out: Grant[] = [];
  for (const tg of toolGrants) {
    for (const cg of delegated) {
      if (EFFECT_ORDER[cg.effect] < EFFECT_ORDER[tg.effect]) continue;
      const op = narrowSelector(tg.opPattern, cg.opPattern);
      const resource = narrowSelector(tg.resourceSelector, cg.resourceSelector);
      if (op === null || resource === null) continue;
      out.push({ opPattern: op, resourceSelector: resource, effect: tg.effect });
      break; // this tool grant is covered; no need to emit duplicates
    }
  }
  return out;
}

/**
 * D5 deterministic enforcement: a session that ingested untrusted data OR
 * read restricted data may no longer perform external writes — that is the
 * exfiltration path. Internal writes stay (they can't leave the platform);
 * reads stay. This is a pure function of the taint flags, so it is auditable,
 * unit-testable and identical on every runtime.
 */
export function stripExternalWritesOnTaint(grants: Grant[], taint: TaintState): Grant[] {
  if (!taint.ingestedUntrusted && !taint.readRestricted) return grants.slice();
  return grants.filter((g) => g.effect !== 'write-external');
}
