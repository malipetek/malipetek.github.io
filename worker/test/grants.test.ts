/*
 * Track 1A tests — grants.ts: pure grant evaluation (D1 zero ambient
 * authority, D4 deterministic enforcement), tenancy helpers (P1), roles &
 * direct grants (P2) and time-boxed operator grants (A3), all against the real
 * schema: every migration replayed into an in-memory DatabaseSync behind a D1
 * shim (same shape as factory.test.ts).
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import {
  matchOperation,
  matchResource,
  touchesDeniedPath,
  evaluateGrants,
  intersectGrants,
  ensureTenantForOwner,
  ensureProjectTenant,
  createTenantRole,
  assignTenantRole,
  createDirectGrant,
  revokeDirectGrant,
  resolvePrincipalGrants,
  grantOperatorAccess,
  revokeOperatorAccess,
  hasOperatorGrant,
  OPERATOR_MAX_TTL_SECONDS,
  type GrantRule,
} from '../src/grants.ts';

/* ——————————————————————— fixture ——————————————————————— */

function fixture() {
  const sql = new DatabaseSync(':memory:');
  for (const file of readdirSync(new URL('../migrations/', import.meta.url)).filter((f) => f.endsWith('.sql')).sort()) {
    sql.exec(readFileSync(new URL(`../migrations/${file}`, import.meta.url), 'utf8'));
  }
  const DB = {
    prepare(query: string) {
      // node:sqlite binds strictly positionally; rewrite D1-style ?NNN params.
      const order: number[] = [];
      let maxIdx = 0;
      const rewritten = query.replace(/\?(\d*)/g, (_match, digits: string) => {
        const idx = digits ? parseInt(digits, 10) : maxIdx + 1;
        if (idx > maxIdx) maxIdx = idx;
        order.push(idx - 1);
        return '?';
      });
      let values: unknown[] = [];
      const stmt = {
        bind(...args: unknown[]) {
          values = order.length ? order.map((i) => args[i]) : args;
          return stmt;
        },
        async first() {
          return sql.prepare(rewritten).get(...(values as never[])) ?? null;
        },
        async all() {
          return { results: sql.prepare(rewritten).all(...(values as never[])) };
        },
        async run() {
          const r = sql.prepare(rewritten).run(...(values as never[]));
          return { meta: { changes: Number(r.changes) } };
        },
      };
      return stmt;
    },
    async batch(statements: { run: () => Promise<unknown> }[]) {
      return Promise.all(statements.map((s) => s.run()));
    },
  };
  const env = { DB } as never;
  return { sql, env: env as { DB: D1Database } };
}

const nowSec = () => Math.floor(Date.now() / 1000);

function seedUser(sql: DatabaseSync, id: string, email = `${id}@example.com`) {
  sql.prepare(`INSERT INTO users (id, email, role, created_at) VALUES (?, ?, 'client', 1)`).run(id, email);
}

function seedProject(sql: DatabaseSync, id: string, ownerUserId: string | null) {
  sql.prepare(
    `INSERT INTO projects (id, slug, name, created_at, owner_user_id) VALUES (?, ?, ?, 1, ?)`,
  ).run(id, `slug-${id}`, `project ${id}`, ownerUserId);
}

/* ——————————————————————— matchers ——————————————————————— */

test('matchOperation: wildcard, prefix and exact', () => {
  assert.equal(matchOperation('*', 'anything:at:all'), true);
  assert.equal(matchOperation('change:*', 'change:propose'), true);
  assert.equal(matchOperation('change:*', 'change:'), true);
  assert.equal(matchOperation('change:*', 'change'), false);
  assert.equal(matchOperation('change:*', 'context:read'), false);
  assert.equal(matchOperation('repo:write', 'repo:write'), true);
  assert.equal(matchOperation('repo:write', 'repo:read'), false);
});

test('matchResource: wildcard, directory prefix and exact', () => {
  assert.equal(matchResource('*', 'any/thing'), true);
  assert.equal(matchResource('src/*', 'src'), true);
  assert.equal(matchResource('src/*', 'src/app/main.ts'), true);
  assert.equal(matchResource('src/*', 'srcother/file'), false);
  assert.equal(matchResource('src/*', 'lib/x'), false);
  assert.equal(matchResource('config/app.json', 'config/app.json'), true);
  assert.equal(matchResource('config/app.json', 'config/other.json'), false);
});

test('touchesDeniedPath: exact file, directory prefix, path segment, normalized', () => {
  assert.equal(touchesDeniedPath(['src/app.ts'], ['secrets']), false);
  assert.equal(touchesDeniedPath(['secrets'], ['secrets']), true);
  assert.equal(touchesDeniedPath(['secrets/key.pem'], ['secrets']), true);
  assert.equal(touchesDeniedPath(['src/keys/k.pem'], ['keys']), true);
  assert.equal(touchesDeniedPath(['./secrets/key.pem'], ['secrets']), true);
  assert.equal(touchesDeniedPath(['/secrets/key.pem'], ['secrets']), true);
  assert.equal(touchesDeniedPath(['a/b/c.txt'], ['./b']), true);
  assert.equal(touchesDeniedPath(['keyboard/x'], ['keys']), false);
});

/* —————————————————— evaluation (pure) —————————————————— */

test('evaluateGrants: zero ambient authority — empty rules deny', () => {
  const res = evaluateGrants([], { operation: 'change:propose', resource: '*' });
  assert.deepEqual(res, { allowed: false, reason: 'no_matching_grant' });
});

test('evaluateGrants: fail closed when nothing matches op or resource', () => {
  const rules: GrantRule[] = [
    { operationPattern: 'change:*', resourceSelector: 'src/*', effect: 'allow' },
  ];
  assert.equal(
    evaluateGrants(rules, { operation: 'context:read', resource: 'src/app.ts' }).reason,
    'no_matching_grant',
  );
  assert.equal(
    evaluateGrants(rules, { operation: 'change:propose', resource: 'lib/x.ts' }).reason,
    'no_matching_grant',
  );
});

test('evaluateGrants: explicit deny overrides a matching allow', () => {
  const rules: GrantRule[] = [
    { operationPattern: '*', resourceSelector: '*', effect: 'allow' },
    { operationPattern: 'change:*', resourceSelector: '*', effect: 'deny' },
  ];
  assert.deepEqual(evaluateGrants(rules, { operation: 'change:propose', resource: 'x' }), {
    allowed: false,
    reason: 'explicit_deny',
  });
  assert.equal(evaluateGrants(rules, { operation: 'context:read', resource: 'x' }).allowed, true);
});

test('evaluateGrants: proposedOnly re-expresses the reporter role', () => {
  const reporter: GrantRule[] = [
    { operationPattern: 'change:propose', resourceSelector: '*', effect: 'allow', constraints: { proposedOnly: true } },
    { operationPattern: 'change:read', resourceSelector: '*', effect: 'allow' },
  ];
  const proposed = evaluateGrants(reporter, { operation: 'change:propose', resource: 'c1', isProposed: true });
  assert.equal(proposed.allowed, true);
  assert.equal(proposed.matchedRule, reporter[0]);

  const applied = evaluateGrants(reporter, { operation: 'change:propose', resource: 'c1', isProposed: false });
  assert.deepEqual(applied, { allowed: false, reason: 'proposed_only' });
  assert.equal(
    evaluateGrants(reporter, { operation: 'change:propose', resource: 'c1' }).reason,
    'proposed_only',
  );
  // Unconstrained read still works without the proposed flag.
  assert.equal(evaluateGrants(reporter, { operation: 'change:read', resource: 'c1' }).allowed, true);
});

test('evaluateGrants: deniedPaths re-expresses protected areas', () => {
  const rules: GrantRule[] = [
    {
      operationPattern: 'change:propose',
      resourceSelector: '*',
      effect: 'allow',
      constraints: { deniedPaths: ['protected', 'config/.env'] },
    },
  ];
  const ok = evaluateGrants(rules, {
    operation: 'change:propose',
    resource: 'c1',
    isProposed: true,
    touchedPaths: ['src/app.ts', 'README.md'],
  });
  assert.equal(ok.allowed, true);

  for (const touched of [['protected/x.txt'], ['./protected'], ['src/protected/y'], ['a/config/.env']]) {
    assert.deepEqual(
      evaluateGrants(rules, { operation: 'change:propose', resource: 'c1', touchedPaths: touched }),
      { allowed: false, reason: 'protected_path' },
    );
  }
});

test('evaluateGrants: maxCostCents bounds the operation', () => {
  const rules: GrantRule[] = [
    { operationPattern: '*', resourceSelector: '*', effect: 'allow', constraints: { maxCostCents: 500 } },
  ];
  assert.equal(
    evaluateGrants(rules, { operation: 'op', resource: 'r', estimatedCostCents: 500 }).allowed,
    true,
  );
  assert.equal(evaluateGrants(rules, { operation: 'op', resource: 'r' }).allowed, true);
  assert.deepEqual(
    evaluateGrants(rules, { operation: 'op', resource: 'r', estimatedCostCents: 501 }),
    { allowed: false, reason: 'cost_limit_exceeded' },
  );
});

test('evaluateGrants: one satisfying allow rule is enough', () => {
  const rules: GrantRule[] = [
    { operationPattern: '*', resourceSelector: '*', effect: 'allow', constraints: { proposedOnly: true } },
    { operationPattern: '*', resourceSelector: '*', effect: 'allow' },
  ];
  assert.equal(evaluateGrants(rules, { operation: 'op', resource: 'r' }).allowed, true);
});

/* —————————————————— intersection (pure) —————————————————— */

test('intersectGrants: narrows op and resource to the overlap', () => {
  const tool: GrantRule[] = [{ operationPattern: 'change:*', resourceSelector: '*', effect: 'allow' }];
  const caller: GrantRule[] = [
    { operationPattern: 'change:propose', resourceSelector: 'src/*', effect: 'allow' },
  ];
  const narrowed = intersectGrants(tool, caller);
  assert.equal(narrowed.length, 1);
  assert.equal(narrowed[0].operationPattern, 'change:propose');
  assert.equal(narrowed[0].resourceSelector, 'src/*');

  // The result permits only what BOTH sides allowed.
  assert.equal(
    evaluateGrants(narrowed, { operation: 'change:propose', resource: 'src/a.ts' }).allowed,
    true,
  );
  assert.equal(
    evaluateGrants(narrowed, { operation: 'change:approve', resource: 'src/a.ts' }).allowed,
    false,
  );
  assert.equal(
    evaluateGrants(narrowed, { operation: 'change:propose', resource: 'lib/a.ts' }).allowed,
    false,
  );
});

test('intersectGrants: merges constraints conservatively', () => {
  const tool: GrantRule[] = [
    {
      operationPattern: '*',
      resourceSelector: '*',
      effect: 'allow',
      constraints: { maxCostCents: 500, deniedPaths: ['a'] },
    },
  ];
  const caller: GrantRule[] = [
    {
      operationPattern: '*',
      resourceSelector: '*',
      effect: 'allow',
      constraints: { proposedOnly: true, maxCostCents: 200, deniedPaths: ['b'] },
    },
  ];
  const [rule] = intersectGrants(tool, caller);
  assert.deepEqual(rule.constraints, {
    proposedOnly: true,
    maxCostCents: 200,
    deniedPaths: ['a', 'b'],
  });
});

test('intersectGrants: preserves deny rules from both sides, drops disjoint allows', () => {
  const tool: GrantRule[] = [
    { operationPattern: 'change:*', resourceSelector: '*', effect: 'allow' },
    { operationPattern: 'admin:*', resourceSelector: '*', effect: 'deny' },
  ];
  const caller: GrantRule[] = [
    { operationPattern: 'context:*', resourceSelector: '*', effect: 'allow' },
    { operationPattern: '*', resourceSelector: 'vault/*', effect: 'deny' },
  ];
  const out = intersectGrants(tool, caller);
  assert.deepEqual(out, [
    { operationPattern: 'admin:*', resourceSelector: '*', effect: 'deny' },
    { operationPattern: '*', resourceSelector: 'vault/*', effect: 'deny' },
  ]);
});

/* —————————————————— tenancy (P1) —————————————————— */

test('ensureTenantForOwner: idempotent personal tenant + owner membership', async () => {
  const { sql, env } = fixture();
  seedUser(sql, 'u1');

  const tenant = await ensureTenantForOwner(env, 'u1', 'Owner One');
  assert.equal(tenant.id, 'ten_u1');
  assert.equal(tenant.slug, 'ten-u1');
  assert.equal(tenant.name, 'Owner One');
  assert.equal(tenant.owner_user_id, 'u1');

  const membership = sql
    .prepare(`SELECT role_id FROM tenant_memberships WHERE tenant_id = 'ten_u1' AND user_id = 'u1'`)
    .get() as { role_id: string };
  assert.equal(membership.role_id, 'role_default_owner');

  // Idempotent: same tenant, no duplicate membership, name preserved.
  const again = await ensureTenantForOwner(env, 'u1');
  assert.equal(again.id, 'ten_u1');
  assert.equal(again.name, 'Owner One');
  const count = sql
    .prepare(`SELECT COUNT(*) c FROM tenant_memberships WHERE tenant_id = 'ten_u1'`)
    .get() as { c: number };
  assert.equal(count.c, 1);
});

test('ensureProjectTenant: lazily attaches owner tenant, null on missing owner/project', async () => {
  const { sql, env } = fixture();
  seedUser(sql, 'u1', 'owner@example.com');
  seedProject(sql, 'p1', 'u1');
  seedProject(sql, 'p_orphan', null);

  // Project predating tenancy gets the owner's personal tenant attached.
  assert.equal(sql.prepare(`SELECT tenant_id FROM projects WHERE id = 'p1'`).get()!.tenant_id, null);
  const tenantId = await ensureProjectTenant(env, 'p1');
  assert.equal(tenantId, 'ten_u1');
  assert.equal(sql.prepare(`SELECT tenant_id FROM projects WHERE id = 'p1'`).get()!.tenant_id, 'ten_u1');

  // Owner membership came along with the tenant.
  const role = sql
    .prepare(`SELECT role_id FROM tenant_memberships WHERE tenant_id = 'ten_u1' AND user_id = 'u1'`)
    .get() as { role_id: string };
  assert.equal(role.role_id, 'role_default_owner');

  // Second call returns the attached tenant without churn.
  assert.equal(await ensureProjectTenant(env, 'p1'), 'ten_u1');

  // Orphaned project and unknown project both fail closed to null.
  assert.equal(await ensureProjectTenant(env, 'p_orphan'), null);
  assert.equal(await ensureProjectTenant(env, 'nope'), null);
});

/* —————————————————— roles & grants (P2) —————————————————— */

test('multi-tenant membership: custom tenant role vs owner role', async () => {
  const { sql, env } = fixture();
  seedUser(sql, 'u1');
  seedUser(sql, 'u2');
  await ensureTenantForOwner(env, 'u1');
  await ensureTenantForOwner(env, 'u2');

  // u2 joins u1's tenant under a custom role limited to context reads.
  const role = await createTenantRole(env, {
    tenantId: 'ten_u1',
    name: 'reader',
    grants: [{ operationPattern: 'context:read', resourceSelector: 'docs/*', effect: 'allow' }],
  });
  await assignTenantRole(env, { tenantId: 'ten_u1', userId: 'u2', roleId: role.id });

  const inU1 = await resolvePrincipalGrants(env, 'ten_u1', 'human', 'u2');
  assert.deepEqual(inU1, [
    { operationPattern: 'context:read', resourceSelector: 'docs/*', effect: 'allow' },
  ]);
  assert.equal(
    evaluateGrants(inU1, { operation: 'context:read', resource: 'docs/a.md' }).allowed,
    true,
  );
  assert.equal(
    evaluateGrants(inU1, { operation: 'context:read', resource: 'src/a.md' }).allowed,
    false,
  );

  // In their own tenant the same user holds the owner bundle.
  const inU2 = await resolvePrincipalGrants(env, 'ten_u2', 'human', 'u2');
  assert.equal(evaluateGrants(inU2, { operation: 'anything', resource: '*' }).allowed, true);

  // Re-assigning swaps the role rather than duplicating membership.
  await assignTenantRole(env, { tenantId: 'ten_u1', userId: 'u2', roleId: 'role_default_reporter' });
  const swapped = await resolvePrincipalGrants(env, 'ten_u1', 'human', 'u2');
  assert.equal(
    evaluateGrants(swapped, { operation: 'context:read', resource: 'docs/a.md' }).allowed,
    false,
  );
  const count = sql
    .prepare(`SELECT COUNT(*) c FROM tenant_memberships WHERE tenant_id = 'ten_u1' AND user_id = 'u2'`)
    .get() as { c: number };
  assert.equal(count.c, 1);
});

test('resolvePrincipalGrants: reporter role bundle gates non-proposed changes', async () => {
  const { sql, env } = fixture();
  seedUser(sql, 'u1');
  seedUser(sql, 'u9');
  await ensureTenantForOwner(env, 'u1');
  await assignTenantRole(env, { tenantId: 'ten_u1', userId: 'u9', roleId: 'role_default_reporter' });

  const rules = await resolvePrincipalGrants(env, 'ten_u1', 'human', 'u9');
  assert.equal(
    evaluateGrants(rules, { operation: 'change:propose', resource: 'c1', isProposed: true }).allowed,
    true,
  );
  assert.deepEqual(
    evaluateGrants(rules, { operation: 'change:propose', resource: 'c1', isProposed: false }),
    { allowed: false, reason: 'proposed_only' },
  );
  assert.equal(
    evaluateGrants(rules, { operation: 'change:approve', resource: 'c1', isProposed: true }).allowed,
    false,
  );
});

test('direct grants: agent principal resolves, revoke and expiry fail closed', async () => {
  const { sql, env } = fixture();
  seedUser(sql, 'u1');
  await ensureTenantForOwner(env, 'u1');

  const grant = await createDirectGrant(env, {
    tenantId: 'ten_u1',
    principalType: 'agent',
    principalId: 'agent_1',
    operationPattern: 'change:propose',
    resourceSelector: 'src/*',
    constraints: { proposedOnly: true },
    grantedBy: 'u1',
  });
  assert.equal(grant.effect, 'allow');
  assert.equal(grant.expires_at, null);

  let rules = await resolvePrincipalGrants(env, 'ten_u1', 'agent', 'agent_1');
  assert.equal(rules.length, 1);
  assert.equal(
    evaluateGrants(rules, { operation: 'change:propose', resource: 'src/a.ts', isProposed: true }).allowed,
    true,
  );

  // Revoked grants disappear from resolution (fail closed).
  await revokeDirectGrant(env, grant.id);
  rules = await resolvePrincipalGrants(env, 'ten_u1', 'agent', 'agent_1');
  assert.equal(rules.length, 0);

  // Expired grants disappear too.
  const timed = await createDirectGrant(env, {
    tenantId: 'ten_u1',
    principalType: 'agent',
    principalId: 'agent_1',
    operationPattern: '*',
    expiresInSeconds: 3600,
  });
  assert.ok(timed.expires_at! > nowSec());
  sql.prepare(`UPDATE grants SET expires_at = ? WHERE id = ?`).run(nowSec() - 1, timed.id);
  rules = await resolvePrincipalGrants(env, 'ten_u1', 'agent', 'agent_1');
  assert.equal(rules.length, 0);
  assert.deepEqual(
    evaluateGrants(rules, { operation: 'anything', resource: '*' }),
    { allowed: false, reason: 'no_matching_grant' },
  );

  // An explicit deny grant travels through resolution and wins over the role bundle.
  await createDirectGrant(env, {
    tenantId: 'ten_u1',
    principalType: 'human',
    principalId: 'u1',
    operationPattern: 'change:approve',
    effect: 'deny',
  });
  const ownerRules = await resolvePrincipalGrants(env, 'ten_u1', 'human', 'u1');
  assert.deepEqual(
    evaluateGrants(ownerRules, { operation: 'change:approve', resource: 'c1' }),
    { allowed: false, reason: 'explicit_deny' },
  );
});

/* —————————————————— operator grants (A3) —————————————————— */

test('operator grants: time-boxed access with scope hierarchy', async () => {
  const { sql, env } = fixture();
  seedUser(sql, 'u1');
  seedUser(sql, 'op1');
  await ensureTenantForOwner(env, 'u1');

  const readGrant = await grantOperatorAccess(env, {
    tenantId: 'ten_u1',
    operatorUserId: 'op1',
    scope: 'read',
    reason: 'inspect issue',
    grantedBy: 'u1',
    ttlSeconds: 3600,
  });
  assert.equal(readGrant.expires_at - readGrant.created_at, 3600);
  assert.equal(await hasOperatorGrant(env, 'ten_u1', 'op1', 'read'), true);
  assert.equal(await hasOperatorGrant(env, 'ten_u1', 'op1'), true); // defaults to read
  assert.equal(await hasOperatorGrant(env, 'ten_u1', 'op1', 'review'), false);
  assert.equal(await hasOperatorGrant(env, 'ten_u1', 'op1', 'admin'), false);

  // A second, higher-scoped grant lifts every level below it.
  await grantOperatorAccess(env, {
    tenantId: 'ten_u1',
    operatorUserId: 'op1',
    scope: 'admin',
    reason: 'full access',
    grantedBy: 'u1',
    ttlSeconds: 600,
  });
  assert.equal(await hasOperatorGrant(env, 'ten_u1', 'op1', 'admin'), true);
  assert.equal(await hasOperatorGrant(env, 'ten_u1', 'op1', 'review'), true);
  assert.equal(await hasOperatorGrant(env, 'ten_u1', 'op1', 'read'), true);

  // A different tenant or operator stays closed.
  assert.equal(await hasOperatorGrant(env, 'ten_other', 'op1', 'read'), false);
  assert.equal(await hasOperatorGrant(env, 'ten_u1', 'op2', 'read'), false);

  // Expiry fails closed.
  sql.prepare(`UPDATE operator_grants SET expires_at = ? WHERE id = ?`).run(nowSec() - 1, readGrant.id);
  assert.equal(await hasOperatorGrant(env, 'ten_u1', 'op1', 'read'), true); // admin grant still covers
  sql.prepare(`UPDATE operator_grants SET expires_at = ?`).run(nowSec() - 1);
  assert.equal(await hasOperatorGrant(env, 'ten_u1', 'op1', 'read'), false);
});

test('operator grants: revocation fails closed immediately', async () => {
  const { sql, env } = fixture();
  seedUser(sql, 'u1');
  seedUser(sql, 'op1');
  await ensureTenantForOwner(env, 'u1');

  const grant = await grantOperatorAccess(env, {
    tenantId: 'ten_u1',
    operatorUserId: 'op1',
    scope: 'review',
    reason: 'review queue',
    grantedBy: 'u1',
    ttlSeconds: 3600,
  });
  assert.equal(await hasOperatorGrant(env, 'ten_u1', 'op1', 'review'), true);

  await revokeOperatorAccess(env, grant.id);
  assert.equal(await hasOperatorGrant(env, 'ten_u1', 'op1', 'review'), false);
  assert.equal(await hasOperatorGrant(env, 'ten_u1', 'op1', 'read'), false);
  const row = sql.prepare(`SELECT revoked_at FROM operator_grants WHERE id = ?`).get(grant.id) as {
    revoked_at: number;
  };
  assert.ok(row.revoked_at > 0);
});

test('operator grants: rejects empty reason and out-of-range TTL', async () => {
  const { sql, env } = fixture();
  seedUser(sql, 'u1');
  seedUser(sql, 'op1');
  await ensureTenantForOwner(env, 'u1');
  const base = { tenantId: 'ten_u1', operatorUserId: 'op1', scope: 'read' as const, grantedBy: 'u1' };

  await assert.rejects(
    () => grantOperatorAccess(env, { ...base, reason: '', ttlSeconds: 60 }),
    /reason_required/,
  );
  await assert.rejects(
    () => grantOperatorAccess(env, { ...base, reason: '   ', ttlSeconds: 60 }),
    /reason_required/,
  );
  for (const ttlSeconds of [0, -5, 1.5, OPERATOR_MAX_TTL_SECONDS + 1]) {
    await assert.rejects(
      () => grantOperatorAccess(env, { ...base, reason: 'r', ttlSeconds }),
      /invalid_ttl/,
    );
  }
  // The one-week boundary itself is accepted.
  const edge = await grantOperatorAccess(env, {
    ...base,
    reason: 'boundary',
    ttlSeconds: OPERATOR_MAX_TTL_SECONDS,
  });
  assert.equal(edge.expires_at - edge.created_at, OPERATOR_MAX_TTL_SECONDS);

  await assert.rejects(
    () => grantOperatorAccess(env, { ...base, scope: 'root' as never, reason: 'r', ttlSeconds: 60 }),
    /invalid_scope/,
  );

  // Rejected attempts wrote nothing.
  const count = sql.prepare(`SELECT COUNT(*) c FROM operator_grants`).get() as { c: number };
  assert.equal(count.c, 1);
});
