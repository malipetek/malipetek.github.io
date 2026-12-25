/*
 * Software Factory Platform v3 — Control-Plane HTTP Router (/factory/*).
 *
 * Reuses the existing portal session authentication (`sessionUser` in portal.ts)
 * and authorizes every tenant operation through Phase 1 `resolvePrincipalGrants`
 * + `evaluateGrants` (D1 zero ambient authority, D4 deterministic enforcement).
 * Public webhook ingress (`/factory/ingress/webhook/:slug`) verifies vault-sealed
 * HMAC-SHA256 signatures via `verifyWebhookIngress` (C3).
 */
import { Hono } from 'hono';
import { type Env, type HonoEnv } from './shared.ts';
import { agentUser, sessionUser } from './portal.ts';
import {
  assignTenantRole,
  createDirectGrant,
  createTenantRole,
  evaluateGrants,
  grantOperatorAccess,
  resolvePrincipalGrants,
  revokeDirectGrant,
  revokeOperatorAccess,
  type GrantConstraints,
  type GrantEffect,
  type GrantRule,
  type OperatorScope,
  type PrincipalType,
} from './grants.ts';
import {
  activeContextForScope,
  checkContextConflicts,
  promoteContext,
  proposeContext,
  type ContextKind,
  type ContextSource,
} from './context.ts';
import {
  listJournal,
  listReviewPolicies,
  saveReviewPolicy,
  type JournalEntityType,
  type PolicyConditions,
  type ReviewRoute,
} from './changePolicy.ts';
import {
  resetBreaker,
  summarizeSpendCents,
  upsertBudgetPolicy,
  type BudgetAction,
  type BudgetPeriod,
  type CostClass,
  type ScopeType,
} from './meter.ts';
import {
  createArtifact,
  deployToPreview,
  getArtifact,
  invokePortalAppOperation,
  listArtifacts,
  promoteToProduction,
  rollbackProduction,
  stageRelease,
  createProductionAppRuntimeAdapter,
  type AppKind,
  type ArtifactRecord,
  type AppSlot,
  type ArtifactMode,
} from './portalApps.ts';
import {
  artifactRuntimeView,
  bindEveryAppTarget,
  discoverAppGateways,
  everyAppOperations,
  publicBinding,
  readAppBinding,
  runtimeProjectIdFor,
} from './everyappApp.ts';
import { queueEveryAppStatusRefresh } from './everyapp.ts';
import { connectGateway, everyAppConnectorSlug, everyAppToolCallBody, syncEveryAppToolsForProject } from './everyappConnector.ts';
import {
  approveAndExecuteQueuedWrite,
  bindConnector,
  invokeConnectorOperation,
  registerConnector,
  registerIngressEndpoint,
  rejectQueuedWrite,
  verifyWebhookIngress,
  type ConnectorAuthKind,
  type ConnectorDefinition,
  type IngressKind,
  type InvokeResult,
} from './connectors.ts';
import { pinModel, publishEvent, type EventSource, type ModelStepType, type PinScopeType } from './eventBus.ts';
import {
  createAutomation,
  createProductionAutomationAdapters,
  executeAutomationRun,
  findMatchingAutomations,
  instantiateAutomationTemplate,
  listAutomations,
  replayAutomationDryRun,
  resumeAutomationRun,
  type AutomationDag,
} from './automations.ts';
import {
  createProductionAuthBrokerRegistry,
  generateConnectorFromGraphQL,
  generateConnectorFromOpenApi,
  listConnectorCatalog,
  publishConnectorToCatalog,
  recordConnectorHealthCheck,
  registerMcpWrapper,
  type McpHostingMode,
  type OpenApiSpecLike,
} from './connectorCatalog.ts';
import { defineClassification } from './governance.ts';
import { handleAppMcpRequest, type McpRpcRequest } from './appMcp.ts';
import { isSuperAdmin } from './projectAccess.ts';
import {
  decideTemplateUpdate,
  instantiateTemplate,
  listVisibleTemplates,
  proposeTemplateUpdate,
  publishTemplate,
  type TemplateSnapshot,
  type TemplateVisibility,
} from './templates.ts';
import {
  batchDecideInbox,
  evaluateOutboundJudge,
  exportTenantData,
  getCrossTenantAppsView,
  getCrossTenantOpsView,
  listApprovalInbox,
  offboardTenant,
  runChassisCanaryCheck,
  transferPrincipalOwnership,
  type InboxItemKind,
} from './opsAndInbox.ts';
import { rewrapLegacySecrets } from './vault.ts';
import { listNodeTokens, mintNodeToken, revokeNodeToken } from './nodeAuth.ts';
import {
  completeNativeOAuthCallback,
  listNativeOAuthProviders,
  revokeNativeOAuthBinding,
  startNativeOAuth,
} from './nativeOAuth.ts';

type FactoryUser = { id: string; email: string; role: string };
type FactoryEnv = HonoEnv & { Variables: { factoryUser: FactoryUser } };

export const factoryApi = new Hono<FactoryEnv>();

type FactoryApiRuntimeEnv = HonoEnv['Bindings'] & {
  FACTORY_EVENTS_QUEUE?: { send(msg: unknown): Promise<void> };
};

function factoryEventsQueue(env: HonoEnv['Bindings']): { send(msg: unknown): Promise<void> } | undefined {
  return (env as FactoryApiRuntimeEnv).FACTORY_EVENTS_QUEUE;
}

async function superAdminSession(
  env: HonoEnv['Bindings'],
  authorization: string | undefined,
): Promise<{ user: FactoryUser } | { errorStatus: 401 | 403 }> {
  const token = authorization?.startsWith('Bearer ') ? authorization.slice(7).trim() : '';
  if (!token) return { errorStatus: 401 };
  const user = await sessionUser(env, token);
  if (!user) return { errorStatus: 401 };
  if (!isSuperAdmin(user)) return { errorStatus: 403 };
  return { user: { id: user.id, email: user.email, role: user.role } };
}

function superAdminErrorBody(status: 401 | 403): { error: 'unauthorized' | 'forbidden' } {
  return { error: status === 401 ? 'unauthorized' : 'forbidden' };
}

/** Public generic ingress: signed inbound webhook (C3 -> P6 Event Bus). Verified by vault-sealed HMAC secret. */
factoryApi.post('/factory/ingress/webhook/:slug', async (c) => {
  const slug = c.req.param('slug');
  const rawBody = await c.req.text();
  const sig = c.req.header('x-signature-256') ?? c.req.header('x-hub-signature-256') ?? '';
  const verified = await verifyWebhookIngress(c.env, { slug, rawBody, signatureHeader: sig });
  if (!verified.ok || !verified.endpoint) return c.json({ error: 'invalid_signature' }, 401);
  let parsedPayload: Record<string, unknown> = { raw: rawBody };
  try {
    const obj = JSON.parse(rawBody);
    if (obj && typeof obj === 'object' && !Array.isArray(obj)) parsedPayload = obj as Record<string, unknown>;
  } catch {
    /* keep raw payload */
  }
  const deliveryId = c.req.header('x-delivery-id') || c.req.header('x-request-id') || null;
  const published = await publishEvent(c.env, {
    tenantId: verified.endpoint.tenantId,
    projectId: verified.endpoint.projectId ?? undefined,
    source: 'webhook',
    eventType: verified.endpoint.targetOperation || 'webhook.received',
    trustTier: 'untrusted',
    idempotencyKey: deliveryId ? `wh:${slug}:${deliveryId}` : undefined,
    payload: parsedPayload,
    queue: factoryEventsQueue(c.env),
  });
  return c.json({
    ok: true,
    eventId: published.event.id,
    duplicate: published.duplicate,
    tenantId: verified.endpoint.tenantId,
    projectId: verified.endpoint.projectId,
    targetArtifactId: verified.endpoint.targetArtifactId,
    targetOperation: verified.endpoint.targetOperation,
    trustTier: 'untrusted',
  });
});

/**
 * Public native-OAuth browser callback. It intentionally sits outside the
 * tenant session middleware: the sealed state is the authentication artifact,
 * and the browser is always handed back to the portal connectors tab.
 */
factoryApi.get('/factory/oauth/:provider/callback', async (c) => {
  const provider = c.req.param('provider');
  const portal = (c.env.PORTAL_URL || 'https://ptechsolutions.net').replace(/\/+$/, '');
  const redirect = (query: string) => c.redirect(`${portal}/portal#/factory?tab=connectors&${query}`, 302);
  if (c.req.query('error')) {
    return redirect(`oauthError=${encodeURIComponent(c.req.query('error') || 'access_denied')}`);
  }
  try {
    const out = await completeNativeOAuthCallback(c.env, {
      provider,
      code: c.req.query('code') ?? '',
      state: c.req.query('state') ?? '',
    });
    // A connect started from a project returns to that project's page.
    if (out.returnTo && /^\/portal[A-Za-z0-9/#?=&._-]*$/.test(out.returnTo)) {
      return c.redirect(`${portal}${out.returnTo}${out.returnTo.includes('?') ? '&' : '?'}connected=${encodeURIComponent(out.provider)}`, 302);
    }
    return redirect(`connected=${encodeURIComponent(out.provider)}`);
  } catch (err) {
    const raw = err instanceof Error ? err.message : 'oauth_callback_failed';
    const code = /^[a-z0-9_:-]{1,80}$/i.test(raw) ? raw : 'oauth_callback_failed';
    return redirect(`oauthError=${encodeURIComponent(code)}`);
  }
});

/** List all tenants the authenticated caller belongs to (P1 discovery). */
factoryApi.get('/factory/tenants', async (c) => {
  const header = c.req.header('authorization') ?? '';
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  if (!token) return c.json({ error: 'unauthorized' }, 401);
  const user = (await sessionUser(c.env, token)) ?? (await agentUser(c.env, token));
  if (!user) return c.json({ error: 'unauthorized' }, 401);
  const { results } = await c.env.DB.prepare(
    `SELECT t.id, t.slug, t.name, t.owner_user_id, u.name AS ownerName, tm.role_id, r.name AS role_name
       FROM tenant_memberships tm
       JOIN tenants t ON t.id = tm.tenant_id
       LEFT JOIN users u ON u.id = t.owner_user_id
       LEFT JOIN roles r ON r.id = tm.role_id
      WHERE tm.user_id = ?
      ORDER BY t.created_at ASC`,
  )
    .bind(user.id)
    .all();
  return c.json({ tenants: results ?? [] });
});

/** Every tenant control-plane route accepts either a portal session token or a client agent token (`cat_...`, K2 parity). */
factoryApi.use('/factory/tenants/*', async (c, next) => {
  const header = c.req.header('authorization') ?? '';
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  if (!token) return c.json({ error: 'unauthorized' }, 401);
  const user = (await sessionUser(c.env, token)) ?? (await agentUser(c.env, token));
  if (!user) return c.json({ error: 'unauthorized' }, 401);
  c.set('factoryUser', { id: user.id, email: user.email, role: user.role });
  return next();
});

async function requireGrant(
  c: { env: HonoEnv['Bindings']; get(key: 'factoryUser'): FactoryUser },
  tenantId: string,
  operation: string,
  resource: string,
  extra?: { isProposed?: boolean },
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const user = c.get('factoryUser');
  const grants = await resolvePrincipalGrants(c.env, tenantId, 'human', user.id);
  const res = evaluateGrants(grants, { operation, resource, isProposed: extra?.isProposed });
  if (!res.allowed) return { ok: false, reason: res.reason ?? 'denied' };
  return { ok: true };
}

/* ==================== P3: Artifacts & Releases ==================== */

factoryApi.get('/factory/tenants/:tenantId/artifacts', async (c) => {
  const tenantId = c.req.param('tenantId');
  const check = await requireGrant(c, tenantId, 'artifact:read', `tenant:${tenantId}`);
  if (!check.ok) return c.json({ error: 'forbidden', reason: check.reason }, 403);
  const projectId = c.req.query('projectId') || undefined;
  const productId = c.req.query('productId') || undefined;
  const artifacts = await listArtifacts(c.env, tenantId, projectId, productId);
  return c.json({ artifacts });
});

factoryApi.post('/factory/tenants/:tenantId/artifacts', async (c) => {
  const tenantId = c.req.param('tenantId');
  const check = await requireGrant(c, tenantId, 'artifact:write', `tenant:${tenantId}`);
  if (!check.ok) return c.json({ error: 'forbidden', reason: check.reason }, 403);
  const body = (await c.req.json().catch(() => null)) as {
    projectId?: string;
    productId?: string;
    slug?: string;
    name?: string;
    mode?: ArtifactMode;
    appKind?: AppKind | null;
    visibility?: string;
    manifest?: Record<string, unknown>;
  } | null;
  // An app is attached to a project or, for the whole product, to a product.
  if ((!body?.projectId && !body?.productId) || !body.slug || !body.name || !body.mode) {
    return c.json({ error: 'bad_request' }, 400);
  }
  try {
    const artifact = await createArtifact(c.env, {
      tenantId,
      projectId: body.projectId,
      productId: body.productId,
      slug: body.slug,
      name: body.name,
      mode: body.mode,
      appKind: body.appKind,
      visibility: body.visibility,
      manifest: body.manifest,
    });
    return c.json({ artifact }, 201);
  } catch (err) {
    return c.json({ error: String((err as Error).message || 'artifact_error') }, 400);
  }
});

factoryApi.post('/factory/tenants/:tenantId/artifacts/:id/releases', async (c) => {
  const tenantId = c.req.param('tenantId');
  const artifactId = c.req.param('id');
  const check = await requireGrant(c, tenantId, 'artifact:release', `artifact:${artifactId}`);
  if (!check.ok) return c.json({ error: 'forbidden', reason: check.reason }, 403);
  const body = (await c.req.json().catch(() => null)) as {
    sourceSha?: string;
    bundleCode?: string;
    schemaMigrations?: string[];
    operations?: Array<{ name: string; effect: 'read' | 'write-internal' | 'write-external' }>;
    dependencies?: string[];
  } | null;
  try {
    const release = await stageRelease(c.env, {
      tenantId,
      artifactId,
      sourceSha: body?.sourceSha,
      bundleCode: body?.bundleCode,
      schemaMigrations: body?.schemaMigrations,
      operations: body?.operations,
      dependencies: body?.dependencies,
      createdBy: c.get('factoryUser').id,
    });
    return c.json({ release }, 201);
  } catch (err) {
    return c.json({ error: String((err as Error).message || 'release_error') }, 400);
  }
});

factoryApi.post('/factory/tenants/:tenantId/artifacts/:id/preview', async (c) => {
  const tenantId = c.req.param('tenantId');
  const artifactId = c.req.param('id');
  const check = await requireGrant(c, tenantId, 'artifact:deploy', `artifact:${artifactId}`);
  if (!check.ok) return c.json({ error: 'forbidden', reason: check.reason }, 403);
  const body = (await c.req.json().catch(() => null)) as { releaseId?: string } | null;
  if (!body?.releaseId) return c.json({ error: 'release_id_required' }, 400);
  try {
    await deployToPreview(c.env, { tenantId, artifactId, releaseId: body.releaseId, actorId: c.get('factoryUser').id });
    return c.json({ ok: true });
  } catch (err) {
    return c.json({ error: String((err as Error).message || 'preview_error') }, 400);
  }
});

factoryApi.post('/factory/tenants/:tenantId/artifacts/:id/promote', async (c) => {
  const tenantId = c.req.param('tenantId');
  const artifactId = c.req.param('id');
  const check = await requireGrant(c, tenantId, 'artifact:promote', `artifact:${artifactId}`);
  if (!check.ok) return c.json({ error: 'forbidden', reason: check.reason }, 403);
  const body = (await c.req.json().catch(() => null)) as { releaseId?: string } | null;
  if (!body?.releaseId) return c.json({ error: 'release_id_required' }, 400);
  try {
    const out = await promoteToProduction(c.env, {
      tenantId,
      artifactId,
      releaseId: body.releaseId,
      actorId: c.get('factoryUser').id,
    });
    return c.json(out);
  } catch (err) {
    return c.json({ error: String((err as Error).message || 'promote_error') }, 400);
  }
});

factoryApi.post('/factory/tenants/:tenantId/artifacts/:id/rollback', async (c) => {
  const tenantId = c.req.param('tenantId');
  const artifactId = c.req.param('id');
  const check = await requireGrant(c, tenantId, 'artifact:promote', `artifact:${artifactId}`);
  if (!check.ok) return c.json({ error: 'forbidden', reason: check.reason }, 403);
  const body = (await c.req.json().catch(() => ({}))) as { targetReleaseId?: string } | null;
  try {
    const out = await rollbackProduction(c.env, {
      tenantId,
      artifactId,
      targetReleaseId: body?.targetReleaseId,
      actorId: c.get('factoryUser').id,
    });
    return c.json(out);
  } catch (err) {
    return c.json({ error: String((err as Error).message || 'rollback_error') }, 400);
  }
});

/* ==================== P3b: App-scoped EveryApp runtime ====================
 *
 * An `external_target` artifact binds its own Gateway app in its manifest —
 * the project's `deploy_target` (which a website may already use) is never
 * touched. The status report and tool-sync check live on the artifact's
 * project (for a product app, the product's main project); the connector
 * stays one per (tenant, gateway).
 */

factoryApi.get('/factory/tenants/:tenantId/artifacts/:id/runtime', async (c) => {
  const tenantId = c.req.param('tenantId');
  const artifactId = c.req.param('id');
  const check = await requireGrant(c, tenantId, 'artifact:read', `artifact:${artifactId}`);
  if (!check.ok) return c.json({ error: 'forbidden', reason: check.reason }, 403);
  const artifact = await getArtifact(c.env, tenantId, artifactId);
  if (!artifact) return c.json({ error: 'not_found' }, 404);
  return c.json(await artifactRuntimeView(c.env, artifact));
});

factoryApi.put('/factory/tenants/:tenantId/artifacts/:id/target', async (c) => {
  const tenantId = c.req.param('tenantId');
  const artifactId = c.req.param('id');
  const check = await requireGrant(c, tenantId, 'artifact:write', `artifact:${artifactId}`);
  if (!check.ok) return c.json({ error: 'forbidden', reason: check.reason }, 403);
  const artifact = await getArtifact(c.env, tenantId, artifactId);
  if (!artifact) return c.json({ error: 'not_found' }, 404);
  const body = await c.req.json().catch(() => null);
  const out = await bindEveryAppTarget(c.env, { artifact, body, actorId: c.get('factoryUser').id });
  if (!out.ok) return c.json({ error: out.error, ...(out.accounts ? { accounts: out.accounts } : {}) }, 400);
  const updated = await getArtifact(c.env, tenantId, artifactId);
  return c.json({
    ok: true,
    binding: publicBinding(out.binding),
    cloudflareWrites: 0,
    runtime: updated ? await artifactRuntimeView(c.env, updated) : null,
  });
});

/** App-scoped EveryApp routes need a validated manifest binding first. */
async function boundArtifact(
  env: Env,
  tenantId: string,
  artifactId: string,
): Promise<{ artifact: ArtifactRecord; binding: NonNullable<ReturnType<typeof readAppBinding>>; projectId: string | null } | { error: string; status: 400 | 404 }> {
  const artifact = await getArtifact(env, tenantId, artifactId);
  if (!artifact) return { error: 'not_found', status: 404 };
  const binding = readAppBinding(artifact.manifest);
  if (!binding) return { error: 'not_bound', status: 400 };
  return { artifact, binding, projectId: await runtimeProjectIdFor(env, artifact) };
}

/**
 * The Gateways this artifact may bind to — the owner's already-used ones
 * included (many apps share one Gateway; "claimed" is fine here) — plus the
 * Cloudflare grants `PUT /target` accepts, so no ids are ever typed by hand.
 * Read-only: it only collects what D1 already knows, it never probes.
 */
factoryApi.get('/factory/tenants/:tenantId/artifacts/:id/everyapp/gateways', async (c) => {
  const tenantId = c.req.param('tenantId');
  const artifactId = c.req.param('id');
  const check = await requireGrant(c, tenantId, 'artifact:read', `artifact:${artifactId}`);
  if (!check.ok) return c.json({ error: 'forbidden', reason: check.reason }, 403);
  const artifact = await getArtifact(c.env, tenantId, artifactId);
  if (!artifact) return c.json({ error: 'not_found' }, 404);
  if (artifact.mode !== 'external_target') return c.json({ error: 'not_external_target' }, 400);
  return c.json({ ok: true, ...(await discoverAppGateways(c.env, artifact)) });
});

factoryApi.post('/factory/tenants/:tenantId/artifacts/:id/everyapp/refresh', async (c) => {
  const tenantId = c.req.param('tenantId');
  const artifactId = c.req.param('id');
  const check = await requireGrant(c, tenantId, 'artifact:write', `artifact:${artifactId}`);
  if (!check.ok) return c.json({ error: 'forbidden', reason: check.reason }, 403);
  const bound = await boundArtifact(c.env, tenantId, artifactId);
  if ('error' in bound) return c.json({ error: bound.error }, bound.status);
  if (!bound.projectId) return c.json({ error: 'no_project' }, 400);
  const queued = await queueEveryAppStatusRefresh(c.env, {
    projectId: bound.projectId,
    userId: c.get('factoryUser').id,
    accountId: bound.binding.accountId,
  });
  return c.json({ ok: true, ...queued });
});

factoryApi.post('/factory/tenants/:tenantId/artifacts/:id/everyapp/connect', async (c) => {
  const tenantId = c.req.param('tenantId');
  const artifactId = c.req.param('id');
  const check = await requireGrant(c, tenantId, 'connector:bind', `artifact:${artifactId}`);
  if (!check.ok) return c.json({ error: 'forbidden', reason: check.reason }, 403);
  const bound = await boundArtifact(c.env, tenantId, artifactId);
  if ('error' in bound) return c.json({ error: bound.error }, bound.status);
  const body = (await c.req.json().catch(() => ({}))) as { returnTo?: string } | null;
  try {
    const out = await connectGateway(c.env, {
      tenantId,
      projectId: bound.projectId ?? undefined,
      userId: c.get('factoryUser').id,
      gatewayDomain: bound.binding.gatewayDomain,
      returnTo: typeof body?.returnTo === 'string' ? body.returnTo : undefined,
    });
    return c.json({ ok: true, authorizeUrl: out.authorizeUrl, connectorId: out.connectorId, slug: out.slug });
  } catch (err) {
    const code = err instanceof Error && /^[a-z0-9_:-]{1,80}$/i.test(err.message) ? err.message : 'everyapp_connect_failed';
    return c.json({ error: code }, 400);
  }
});

factoryApi.post('/factory/tenants/:tenantId/artifacts/:id/everyapp/sync-tools', async (c) => {
  const tenantId = c.req.param('tenantId');
  const artifactId = c.req.param('id');
  const check = await requireGrant(c, tenantId, 'connector:write', `artifact:${artifactId}`);
  if (!check.ok) return c.json({ error: 'forbidden', reason: check.reason }, 403);
  const bound = await boundArtifact(c.env, tenantId, artifactId);
  if ('error' in bound) return c.json({ error: bound.error }, bound.status);
  if (!bound.projectId) return c.json({ error: 'no_project' }, 400);
  try {
    const out = await syncEveryAppToolsForProject(c.env, {
      tenantId,
      projectId: bound.projectId,
      gatewayDomain: bound.binding.gatewayDomain,
    });
    const operations = everyAppOperations(out.operations, bound.binding.appId);
    return c.json({ ok: true, toolCount: out.toolCount, appToolCount: operations.length, apps: out.apps, compact: out.compact, operations });
  } catch (err) {
    const code = err instanceof Error && /^[a-z0-9_:-]{1,80}$/i.test(err.message) ? err.message : 'everyapp_sync_failed';
    return c.json({ error: code }, 400);
  }
});

/**
 * Call one of this app's own synced tools through the gateway connector.
 * Only operations `everyAppOperations` attributes to the bound appId run — a
 * foreign or unknown name is refused before any token is touched. Reads
 * execute; writes land in the deferred outbox for a person's approval (C5).
 */
factoryApi.post('/factory/tenants/:tenantId/artifacts/:id/everyapp/invoke', async (c) => {
  const tenantId = c.req.param('tenantId');
  const artifactId = c.req.param('id');
  const check = await requireGrant(c, tenantId, 'artifact:write', `artifact:${artifactId}`);
  if (!check.ok) return c.json({ error: 'forbidden', reason: check.reason }, 403);
  const user = c.get('factoryUser');
  const body = (await c.req.json().catch(() => null)) as { operation?: unknown; input?: unknown } | null;
  const operation = typeof body?.operation === 'string' ? body.operation.trim() : '';
  if (!operation) return c.json({ error: 'operation_required' }, 400);
  if (body?.input !== undefined && (typeof body.input !== 'object' || body.input === null || Array.isArray(body.input))) {
    return c.json({ error: 'bad_input' }, 400);
  }
  const input = (body?.input ?? {}) as Record<string, unknown>;
  const bound = await boundArtifact(c.env, tenantId, artifactId);
  if ('error' in bound) return c.json({ error: bound.error }, bound.status);
  const slug = await everyAppConnectorSlug(bound.binding.gatewayDomain);
  const connector = await c.env.DB.prepare('SELECT id, definition_json FROM connectors WHERE tenant_id = ? AND slug = ?')
    .bind(tenantId, slug)
    .first<{ id: string; definition_json: string }>();
  if (!connector) return c.json({ error: 'connector_not_found' }, 400);
  const bindingRow = await c.env.DB.prepare(
    `SELECT id FROM connector_bindings WHERE tenant_id = ? AND connector_id = ? AND status = 'active'
      ORDER BY (project_id = ?) DESC, created_at DESC LIMIT 1`,
  ).bind(tenantId, connector.id, bound.projectId ?? '').first<{ id: string }>();
  if (!bindingRow) return c.json({ error: 'connector_not_connected' }, 400);
  let definition: { operations?: unknown } = {};
  try { definition = JSON.parse(connector.definition_json || '{}') as { operations?: unknown }; } catch { definition = {}; }
  const op = everyAppOperations(definition.operations, bound.binding.appId).find((o) => o.name === operation);
  if (!op) return c.json({ error: 'app_operation_not_found' }, 400);
  const grants = await resolvePrincipalGrants(c.env, tenantId, 'human', user.id);
  let result: InvokeResult;
  try {
    result = await invokeConnectorOperation(c.env, {
      tenantId,
      projectId: bound.projectId ?? undefined,
      bindingId: bindingRow.id,
      operation,
      resource: `artifact:${artifactId}`,
      params: { name: operation, arguments: input },
      body: everyAppToolCallBody(operation, input),
      principalType: 'human',
      principalId: user.id,
      callerGrants: grants,
      ...(op.effect === 'read' ? {} : { writeMode: 'deferred_outbox' as const }),
    });
  } catch (err) {
    // Token and transport failures stay error codes — never the token or URL.
    const code = err instanceof Error && /^[a-z0-9_:-]{1,80}$/i.test(err.message) ? err.message : 'everyapp_invoke_failed';
    return c.json({ ok: false, status: 'failed', reason: code }, 400);
  }
  if (result.status === 'blocked') return c.json({ ok: false, status: 'blocked', reason: result.reason }, 403);
  if (result.status === 'executed') {
    const ok = result.httpStatus < 400;
    return c.json({ ok, status: 'executed', httpStatus: result.httpStatus, data: result.data }, ok ? 200 : 400);
  }
  if (result.status === 'queued') return c.json({ ok: true, status: 'queued', data: { queuedWriteId: result.queuedWriteId } });
  return c.json({ ok: true, status: 'dry_run', data: result.preview });
});

/* ==================== P4: Connectors & Queued Writes ==================== */

factoryApi.get('/factory/tenants/:tenantId/oauth/providers', async (c) => {
  const tenantId = c.req.param('tenantId');
  const check = await requireGrant(c, tenantId, 'connector:read', `tenant:${tenantId}`);
  if (!check.ok) return c.json({ error: 'forbidden', reason: check.reason }, 403);
  return c.json({ providers: listNativeOAuthProviders(c.env) });
});

factoryApi.post('/factory/tenants/:tenantId/oauth/:provider/start', async (c) => {
  const tenantId = c.req.param('tenantId');
  const check = await requireGrant(c, tenantId, 'connector:write', `tenant:${tenantId}`);
  if (!check.ok) return c.json({ error: 'forbidden', reason: check.reason }, 403);
  const body = (await c.req.json().catch(() => ({}))) as {
    projectId?: string;
    label?: string;
    shop?: string;
    scopes?: string[];
    returnTo?: string;
  } | null;
  try {
    const out = await startNativeOAuth(c.env, {
      tenantId,
      projectId: body?.projectId,
      userId: c.get('factoryUser').id,
      provider: c.req.param('provider'),
      label: body?.label,
      shop: body?.shop,
      scopes: body?.scopes,
      returnTo: body?.returnTo,
    });
    return c.json(out);
  } catch (err) {
    return c.json({ error: String((err as Error).message || 'oauth_start_error') }, 400);
  }
});

factoryApi.delete('/factory/tenants/:tenantId/bindings/:bindingId/oauth', async (c) => {
  const tenantId = c.req.param('tenantId');
  const bindingId = c.req.param('bindingId');
  const check = await requireGrant(c, tenantId, 'connector:write', `binding:${bindingId}`);
  if (!check.ok) return c.json({ error: 'forbidden', reason: check.reason }, 403);
  try {
    const out = await revokeNativeOAuthBinding(c.env, { tenantId, bindingId, actorId: c.get('factoryUser').id });
    return c.json(out);
  } catch (err) {
    return c.json({ error: String((err as Error).message || 'oauth_revoke_error') }, 400);
  }
});

factoryApi.post('/factory/tenants/:tenantId/connectors', async (c) => {
  const tenantId = c.req.param('tenantId');
  const check = await requireGrant(c, tenantId, 'connector:write', `tenant:${tenantId}`);
  if (!check.ok) return c.json({ error: 'forbidden', reason: check.reason }, 403);
  const body = (await c.req.json().catch(() => null)) as {
    slug?: string;
    name?: string;
    authKind?: ConnectorAuthKind;
    baseUrl?: string;
    definition?: ConnectorDefinition;
  } | null;
  if (!body?.slug || !body.name || !body.authKind || !body.definition) {
    return c.json({ error: 'bad_request' }, 400);
  }
  try {
    const connectorId = await registerConnector(c.env, {
      tenantId,
      slug: body.slug,
      name: body.name,
      authKind: body.authKind,
      baseUrl: body.baseUrl,
      definition: body.definition,
      createdBy: c.get('factoryUser').id,
    });
    return c.json({ connector: { id: connectorId, slug: body.slug, name: body.name } }, 201);
  } catch (err) {
    return c.json({ error: String((err as Error).message || 'connector_error') }, 400);
  }
});

factoryApi.post('/factory/tenants/:tenantId/bindings', async (c) => {
  const tenantId = c.req.param('tenantId');
  const check = await requireGrant(c, tenantId, 'connector:bind', `tenant:${tenantId}`);
  if (!check.ok) return c.json({ error: 'forbidden', reason: check.reason }, 403);
  const body = (await c.req.json().catch(() => null)) as {
    projectId?: string;
    connectorId?: string;
    label?: string;
    secrets?: Record<string, string>;
    config?: Record<string, unknown>;
  } | null;
  if (!body?.connectorId || !body.label) return c.json({ error: 'bad_request' }, 400);
  try {
    const bindingId = await bindConnector(c.env, {
      tenantId,
      projectId: body.projectId,
      connectorId: body.connectorId,
      label: body.label,
      secrets: body.secrets,
      config: body.config,
      createdBy: c.get('factoryUser').id,
    });
    return c.json({ binding: { id: bindingId, connectorId: body.connectorId, label: body.label } }, 201);
  } catch (err) {
    return c.json({ error: String((err as Error).message || 'binding_error') }, 400);
  }
});

factoryApi.get('/factory/tenants/:tenantId/queued-writes', async (c) => {
  const tenantId = c.req.param('tenantId');
  const check = await requireGrant(c, tenantId, 'connector:read', `tenant:${tenantId}`);
  if (!check.ok) return c.json({ error: 'forbidden', reason: check.reason }, 403);
  const status = c.req.query('status') || 'pending';
  const { results } = await c.env.DB.prepare(
    `SELECT id, project_id, binding_id, operation, resource, mode, principal_type, principal_id, status, created_at
       FROM queued_writes WHERE tenant_id = ? AND status = ? ORDER BY created_at DESC LIMIT 100`,
  )
    .bind(tenantId, status)
    .all();
  return c.json({ queuedWrites: results ?? [] });
});

factoryApi.post('/factory/tenants/:tenantId/queued-writes/:id/approve', async (c) => {
  const tenantId = c.req.param('tenantId');
  const queuedWriteId = c.req.param('id');
  const check = await requireGrant(c, tenantId, 'connector:approve', `queued_write:${queuedWriteId}`);
  if (!check.ok) return c.json({ error: 'forbidden', reason: check.reason }, 403);
  try {
    const out = await approveAndExecuteQueuedWrite(c.env, {
      tenantId,
      queuedWriteId,
      actorId: c.get('factoryUser').id,
      brokerRegistry: createProductionAuthBrokerRegistry(c.env),
    });
    return c.json(out);
  } catch (err) {
    return c.json({ error: String((err as Error).message || 'approve_error') }, 400);
  }
});

factoryApi.post('/factory/tenants/:tenantId/queued-writes/:id/reject', async (c) => {
  const tenantId = c.req.param('tenantId');
  const queuedWriteId = c.req.param('id');
  const check = await requireGrant(c, tenantId, 'connector:approve', `queued_write:${queuedWriteId}`);
  if (!check.ok) return c.json({ error: 'forbidden', reason: check.reason }, 403);
  const body = (await c.req.json().catch(() => ({}))) as { reason?: string } | null;
  try {
    await rejectQueuedWrite(c.env, {
      tenantId,
      queuedWriteId,
      actorId: c.get('factoryUser').id,
      reason: body?.reason,
    });
    return c.json({ ok: true });
  } catch (err) {
    return c.json({ error: String((err as Error).message || 'reject_error') }, 400);
  }
});

/* ==================== P7: Context & P8: Journal ==================== */

factoryApi.get('/factory/tenants/:tenantId/context', async (c) => {
  const tenantId = c.req.param('tenantId');
  const check = await requireGrant(c, tenantId, 'context:read', `tenant:${tenantId}`);
  if (!check.ok) return c.json({ error: 'forbidden', reason: check.reason }, 403);
  const items = await activeContextForScope(c.env, {
    tenantId,
    projectId: c.req.query('projectId') || null,
    artifactId: c.req.query('artifactId') || null,
    kind: (c.req.query('kind') as ContextKind | undefined) || undefined,
  });
  return c.json({ items });
});

factoryApi.post('/factory/tenants/:tenantId/context', async (c) => {
  const tenantId = c.req.param('tenantId');
  const check = await requireGrant(c, tenantId, 'context:propose', `tenant:${tenantId}`, { isProposed: true });
  if (!check.ok) return c.json({ error: 'forbidden', reason: check.reason }, 403);
  const body = (await c.req.json().catch(() => null)) as {
    projectId?: string;
    artifactId?: string;
    kind?: ContextKind;
    title?: string;
    body?: string;
    source?: ContextSource;
    supersedesId?: string;
  } | null;
  if (!body?.kind || !body.title || !body.body) return c.json({ error: 'bad_request' }, 400);
  try {
    const item = await proposeContext(c.env, {
      tenantId,
      projectId: body.projectId,
      artifactId: body.artifactId,
      kind: body.kind,
      title: body.title,
      body: body.body,
      source: body.source,
      supersedesId: body.supersedesId,
      createdBy: c.get('factoryUser').id,
    });
    return c.json({ item }, 201);
  } catch (err) {
    return c.json({ error: String((err as Error).message || 'context_error') }, 400);
  }
});

factoryApi.post('/factory/tenants/:tenantId/context/:id/check', async (c) => {
  const tenantId = c.req.param('tenantId');
  const id = c.req.param('id');
  const check = await requireGrant(c, tenantId, 'context:check', `context:${id}`);
  if (!check.ok) return c.json({ error: 'forbidden', reason: check.reason }, 403);
  const owned = await c.env.DB.prepare(`SELECT id FROM context_items WHERE id = ? AND tenant_id = ?`).bind(id, tenantId).first();
  if (!owned) return c.json({ error: 'context_not_found' }, 404);
  try {
    const result = await checkContextConflicts(c.env, id);
    return c.json(result);
  } catch (err) {
    return c.json({ error: String((err as Error).message || 'check_error') }, 400);
  }
});

factoryApi.post('/factory/tenants/:tenantId/context/:id/promote', async (c) => {
  const tenantId = c.req.param('tenantId');
  const id = c.req.param('id');
  const check = await requireGrant(c, tenantId, 'context:promote', `context:${id}`);
  if (!check.ok) return c.json({ error: 'forbidden', reason: check.reason }, 403);
  const owned = await c.env.DB.prepare(`SELECT id FROM context_items WHERE id = ? AND tenant_id = ?`).bind(id, tenantId).first();
  if (!owned) return c.json({ error: 'context_not_found' }, 404);
  try {
    const item = await promoteContext(c.env, id, c.get('factoryUser').id);
    return c.json({ item });
  } catch (err) {
    return c.json({ error: String((err as Error).message || 'promote_error') }, 400);
  }
});

factoryApi.get('/factory/tenants/:tenantId/journal/:entityType/:entityId', async (c) => {
  const tenantId = c.req.param('tenantId');
  const check = await requireGrant(c, tenantId, 'change:read', `tenant:${tenantId}`);
  if (!check.ok) return c.json({ error: 'forbidden', reason: check.reason }, 403);
  const entries = await listJournal(
    c.env,
    c.req.param('entityType') as JournalEntityType,
    c.req.param('entityId'),
  );
  return c.json({ entries });
});

/* ==================== P5/P6/H2: Events, Automations & Model Pins ==================== */

factoryApi.post('/factory/tenants/:tenantId/events', async (c) => {
  const tenantId = c.req.param('tenantId');
  const check = await requireGrant(c, tenantId, 'event:publish', `tenant:${tenantId}`);
  if (!check.ok) return c.json({ error: 'forbidden', reason: check.reason }, 403);
  const body = (await c.req.json().catch(() => null)) as {
    projectId?: string;
    source?: EventSource;
    eventType?: string;
    idempotencyKey?: string;
    payload?: Record<string, unknown>;
    dispatch?: boolean;
  } | null;
  if (!body?.source || !body.eventType) return c.json({ error: 'bad_request' }, 400);
  try {
    const published = await publishEvent(c.env, {
      tenantId,
      projectId: body.projectId,
      source: body.source,
      eventType: body.eventType,
      idempotencyKey: body.idempotencyKey,
      payload: body.payload,
      queue: factoryEventsQueue(c.env),
    });
    const runs: Array<{ automationId: string; runId: string; status: string }> = [];
    if (body.dispatch && !published.duplicate && !factoryEventsQueue(c.env)) {
      const matched = await findMatchingAutomations(c.env, tenantId, published.event.source, published.event.eventType);
      for (const auto of matched) {
        const out = await executeAutomationRun(c.env, {
          tenantId,
          automationId: auto.id,
          event: {
            id: published.event.id,
            tenantId,
            projectId: published.event.projectId,
            source: published.event.source,
            eventType: published.event.eventType,
            trustTier: published.event.trustTier,
            payload: published.event.payload,
          },
          adapters: createProductionAutomationAdapters(c.env),
        });
        runs.push({ automationId: auto.id, runId: out.runId, status: out.status });
      }
    }
    return c.json({ event: published.event, duplicate: published.duplicate, runs }, 201);
  } catch (err) {
    return c.json({ error: String((err as Error).message || 'event_error') }, 400);
  }
});

factoryApi.get('/factory/tenants/:tenantId/automations', async (c) => {
  const tenantId = c.req.param('tenantId');
  const check = await requireGrant(c, tenantId, 'automation:read', `tenant:${tenantId}`);
  if (!check.ok) return c.json({ error: 'forbidden', reason: check.reason }, 403);
  const automations = await listAutomations(c.env, tenantId, c.req.query('projectId') || undefined);
  return c.json({ automations });
});

factoryApi.post('/factory/tenants/:tenantId/automations', async (c) => {
  const tenantId = c.req.param('tenantId');
  const check = await requireGrant(c, tenantId, 'automation:write', `tenant:${tenantId}`);
  if (!check.ok) return c.json({ error: 'forbidden', reason: check.reason }, 403);
  const body = (await c.req.json().catch(() => null)) as {
    projectId?: string;
    slug?: string;
    name?: string;
    triggerSource?: string;
    triggerEventType?: string;
    scheduleCron?: string;
    dag?: AutomationDag;
  } | null;
  if (!body?.slug || !body.name || !body.triggerSource || !body.triggerEventType || !body.dag) {
    return c.json({ error: 'bad_request' }, 400);
  }
  try {
    const automation = await createAutomation(c.env, {
      tenantId,
      projectId: body.projectId,
      slug: body.slug,
      name: body.name,
      triggerSource: body.triggerSource,
      triggerEventType: body.triggerEventType,
      scheduleCron: body.scheduleCron,
      dag: body.dag,
      createdBy: c.get('factoryUser').id,
    });
    return c.json({ automation }, 201);
  } catch (err) {
    return c.json({ error: String((err as Error).message || 'automation_error') }, 400);
  }
});

factoryApi.post('/factory/tenants/:tenantId/automations/from-template', async (c) => {
  const tenantId = c.req.param('tenantId');
  const check = await requireGrant(c, tenantId, 'automation:write', `tenant:${tenantId}`);
  if (!check.ok) return c.json({ error: 'forbidden', reason: check.reason }, 403);
  const body = (await c.req.json().catch(() => null)) as {
    projectId?: string;
    templateSlug?: string;
    slug?: string;
    name?: string;
    scheduleCron?: string | null;
  } | null;
  if (!body?.templateSlug) return c.json({ error: 'template_slug_required' }, 400);
  try {
    const automation = await instantiateAutomationTemplate(c.env, {
      tenantId,
      projectId: body.projectId,
      templateSlug: body.templateSlug,
      slug: body.slug,
      name: body.name,
      scheduleCron: body.scheduleCron,
      createdBy: c.get('factoryUser').id,
    });
    return c.json({ automation }, 201);
  } catch (err) {
    return c.json({ error: String((err as Error).message || 'template_error') }, 400);
  }
});

factoryApi.post('/factory/tenants/:tenantId/automation-runs/:runId/resume', async (c) => {
  const tenantId = c.req.param('tenantId');
  const runId = c.req.param('runId');
  const check = await requireGrant(c, tenantId, 'automation:approve', `automation_run:${runId}`);
  if (!check.ok) return c.json({ error: 'forbidden', reason: check.reason }, 403);
  const body = (await c.req.json().catch(() => null)) as { approved?: boolean; note?: string } | null;
  if (typeof body?.approved !== 'boolean') return c.json({ error: 'approved_boolean_required' }, 400);
  try {
    const outcome = await resumeAutomationRun(c.env, {
      tenantId,
      runId,
      approved: body.approved,
      actorId: c.get('factoryUser').id,
      note: body.note,
      adapters: createProductionAutomationAdapters(c.env),
    });
    return c.json(outcome);
  } catch (err) {
    return c.json({ error: String((err as Error).message || 'resume_error') }, 400);
  }
});

factoryApi.post('/factory/tenants/:tenantId/model-pins', async (c) => {
  const tenantId = c.req.param('tenantId');
  const check = await requireGrant(c, tenantId, 'model:pin', `tenant:${tenantId}`);
  if (!check.ok) return c.json({ error: 'forbidden', reason: check.reason }, 403);
  const body = (await c.req.json().catch(() => null)) as {
    scopeType?: PinScopeType;
    scopeId?: string;
    stepType?: ModelStepType | '*';
    provider?: string;
    model?: string;
  } | null;
  if (!body?.scopeType || !body.scopeId || !body.provider || !body.model) {
    return c.json({ error: 'bad_request' }, 400);
  }
  try {
    const out = await pinModel(c.env, {
      scopeType: body.scopeType,
      scopeId: body.scopeId,
      stepType: body.stepType,
      provider: body.provider,
      model: body.model,
      createdBy: c.get('factoryUser').id,
    });
    return c.json(out, 201);
  } catch (err) {
    return c.json({ error: String((err as Error).message || 'pin_error') }, 400);
  }
});

/* ==================== Phase 4: Catalog, Classifications & Per-App MCP ==================== */

factoryApi.get('/factory/tenants/:tenantId/connector-catalog', async (c) => {
  const tenantId = c.req.param('tenantId');
  const check = await requireGrant(c, tenantId, 'connector:read', `tenant:${tenantId}`);
  if (!check.ok) return c.json({ error: 'forbidden', reason: check.reason }, 403);
  const catalog = await listConnectorCatalog(c.env, tenantId);
  return c.json({ catalog });
});

factoryApi.post('/factory/tenants/:tenantId/connectors/:id/publish-catalog', async (c) => {
  const tenantId = c.req.param('tenantId');
  const connectorId = c.req.param('id');
  const check = await requireGrant(c, tenantId, 'connector:publish', `connector:${connectorId}`);
  if (!check.ok) return c.json({ error: 'forbidden', reason: check.reason }, 403);
  const body = (await c.req.json().catch(() => ({}))) as { catalogSlug?: string } | null;
  try {
    const out = await publishConnectorToCatalog(c.env, {
      tenantId,
      connectorId,
      catalogSlug: body?.catalogSlug,
      actorId: c.get('factoryUser').id,
    });
    return c.json(out, 201);
  } catch (err) {
    return c.json({ error: String((err as Error).message || 'publish_error') }, 400);
  }
});

factoryApi.post('/factory/tenants/:tenantId/classifications', async (c) => {
  const tenantId = c.req.param('tenantId');
  const check = await requireGrant(c, tenantId, 'governance:write', `tenant:${tenantId}`);
  if (!check.ok) return c.json({ error: 'forbidden', reason: check.reason }, 403);
  const body = (await c.req.json().catch(() => null)) as {
    label?: string;
    description?: string;
    blockExternalWrite?: boolean;
    requireApprovalOnEgress?: boolean;
  } | null;
  if (!body?.label) return c.json({ error: 'label_required' }, 400);
  try {
    const policy = await defineClassification(c.env, {
      tenantId,
      label: body.label,
      description: body.description,
      blockExternalWrite: body.blockExternalWrite,
      requireApprovalOnEgress: body.requireApprovalOnEgress,
    });
    return c.json({ policy }, 201);
  } catch (err) {
    return c.json({ error: String((err as Error).message || 'classification_error') }, 400);
  }
});

factoryApi.post('/factory/tenants/:tenantId/apps/:artifactId/mcp', async (c) => {
  const tenantId = c.req.param('tenantId');
  const artifactId = c.req.param('artifactId');
  const user = c.get('factoryUser');
  const grants = await resolvePrincipalGrants(c.env, tenantId, 'human', user.id);
  const rpc = (await c.req.json().catch(() => null)) as McpRpcRequest | null;
  if (!rpc || typeof rpc.method !== 'string') {
    return c.json({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'invalid_request' } }, 400);
  }
  const response = await handleAppMcpRequest(c.env, {
    tenantId,
    artifactId,
    slot: c.req.query('slot') === 'preview' ? 'preview' : 'production',
    principalType: 'mcp',
    principalId: user.id,
    callerGrants: grants,
    runtimeAdapter: createProductionAppRuntimeAdapter(c.env),
    rpc,
  });
  return c.json(response);
});

/* ==================== Phase 5: Templates, Inbox, Export/Offboard & Ops ==================== */

const INBOX_KIND_OPERATION: Record<InboxItemKind, string> = {
  proposed_ticket: 'change:approve',
  queued_write: 'connector:approve',
  automation_approval: 'automation:approve',
  context_proposal: 'context:promote',
  template_update: 'template:approve',
};

factoryApi.get('/factory/tenants/:tenantId/templates', async (c) => {
  const tenantId = c.req.param('tenantId');
  const check = await requireGrant(c, tenantId, 'template:read', `tenant:${tenantId}`);
  if (!check.ok) return c.json({ error: 'forbidden', reason: check.reason }, 403);
  const templates = await listVisibleTemplates(c.env, tenantId);
  return c.json({ templates });
});

factoryApi.post('/factory/tenants/:tenantId/templates', async (c) => {
  const tenantId = c.req.param('tenantId');
  const check = await requireGrant(c, tenantId, 'template:publish', `tenant:${tenantId}`);
  if (!check.ok) return c.json({ error: 'forbidden', reason: check.reason }, 403);
  const body = (await c.req.json().catch(() => null)) as {
    slug?: string;
    name?: string;
    description?: string;
    visibility?: TemplateVisibility;
    sharedTenantIds?: string[];
    snapshot?: TemplateSnapshot;
  } | null;
  if (!body?.slug || !body.name || !body.snapshot) return c.json({ error: 'bad_request' }, 400);
  try {
    const template = await publishTemplate(c.env, {
      authorTenantId: tenantId,
      slug: body.slug,
      name: body.name,
      description: body.description,
      visibility: body.visibility,
      sharedTenantIds: body.sharedTenantIds,
      snapshot: body.snapshot,
      createdBy: c.get('factoryUser').id,
    });
    return c.json({ template }, 201);
  } catch (err) {
    return c.json({ error: String((err as Error).message || 'template_error') }, 400);
  }
});

factoryApi.post('/factory/tenants/:tenantId/templates/:id/instantiate', async (c) => {
  const tenantId = c.req.param('tenantId');
  const templateId = c.req.param('id');
  const check = await requireGrant(c, tenantId, 'template:instantiate', `template:${templateId}`);
  if (!check.ok) return c.json({ error: 'forbidden', reason: check.reason }, 403);
  const body = (await c.req.json().catch(() => null)) as {
    projectId?: string;
    connectorBindingsMap?: Record<string, string>;
    contextSlotValues?: Record<string, string>;
    followUpdates?: boolean;
  } | null;
  if (!body?.projectId) return c.json({ error: 'project_id_required' }, 400);
  try {
    const out = await instantiateTemplate(c.env, {
      tenantId,
      projectId: body.projectId,
      templateId,
      connectorBindingsMap: body.connectorBindingsMap,
      contextSlotValues: body.contextSlotValues,
      followUpdates: body.followUpdates,
      actorId: c.get('factoryUser').id,
    });
    return c.json(out, 201);
  } catch (err) {
    const msg = String((err as Error).message || 'instantiate_error');
    return c.json({ error: msg }, msg === 'template_forbidden' ? 403 : 400);
  }
});

factoryApi.post('/factory/tenants/:tenantId/template-instances/:id/propose-update', async (c) => {
  const tenantId = c.req.param('tenantId');
  const instanceId = c.req.param('id');
  const check = await requireGrant(c, tenantId, 'template:update', `template_instance:${instanceId}`);
  if (!check.ok) return c.json({ error: 'forbidden', reason: check.reason }, 403);
  try {
    const proposal = await proposeTemplateUpdate(c.env, {
      tenantId,
      instanceId,
      actorId: c.get('factoryUser').id,
    });
    return c.json({ proposal });
  } catch (err) {
    return c.json({ error: String((err as Error).message || 'propose_update_error') }, 400);
  }
});

factoryApi.post('/factory/tenants/:tenantId/template-updates/:id/decide', async (c) => {
  const tenantId = c.req.param('tenantId');
  const updateId = c.req.param('id');
  const check = await requireGrant(c, tenantId, 'template:approve', `template_update:${updateId}`);
  if (!check.ok) return c.json({ error: 'forbidden', reason: check.reason }, 403);
  const body = (await c.req.json().catch(() => null)) as { approve?: boolean } | null;
  if (typeof body?.approve !== 'boolean') return c.json({ error: 'approve_boolean_required' }, 400);
  try {
    const out = await decideTemplateUpdate(c.env, {
      tenantId,
      updateId,
      approve: body.approve,
      actorId: c.get('factoryUser').id,
    });
    return c.json(out);
  } catch (err) {
    return c.json({ error: String((err as Error).message || 'decide_update_error') }, 400);
  }
});

factoryApi.get('/factory/tenants/:tenantId/inbox', async (c) => {
  const tenantId = c.req.param('tenantId');
  const check = await requireGrant(c, tenantId, 'change:read', `tenant:${tenantId}`);
  if (!check.ok) return c.json({ error: 'forbidden', reason: check.reason }, 403);
  const items = await listApprovalInbox(c.env, tenantId);
  return c.json({ items });
});

factoryApi.post('/factory/tenants/:tenantId/inbox/batch', async (c) => {
  const tenantId = c.req.param('tenantId');
  const body = (await c.req.json().catch(() => null)) as {
    decision?: 'approve' | 'reject';
    items?: Array<{ kind: InboxItemKind; id: string }>;
    note?: string;
  } | null;
  if (!body || (body.decision !== 'approve' && body.decision !== 'reject') || !Array.isArray(body.items) || body.items.length === 0) {
    return c.json({ error: 'bad_request' }, 400);
  }
  for (const item of body.items) {
    const op = INBOX_KIND_OPERATION[item.kind];
    if (!op) return c.json({ error: `invalid_inbox_kind:${String(item.kind)}` }, 400);
    const check = await requireGrant(c, tenantId, op, `${item.kind}:${item.id}`);
    if (!check.ok) return c.json({ error: 'forbidden', reason: check.reason, item }, 403);
  }
  const results = await batchDecideInbox(c.env, {
    tenantId,
    actorId: c.get('factoryUser').id,
    decision: body.decision,
    asAdmin: c.get('factoryUser').role === 'admin',
    items: body.items,
    note: body.note,
  });
  return c.json({ results });
});

factoryApi.get('/factory/tenants/:tenantId/export', async (c) => {
  const tenantId = c.req.param('tenantId');
  const check = await requireGrant(c, tenantId, 'tenant:export', `tenant:${tenantId}`);
  if (!check.ok) return c.json({ error: 'forbidden', reason: check.reason }, 403);
  try {
    const data = await exportTenantData(c.env, tenantId);
    return c.json(data);
  } catch (err) {
    return c.json({ error: String((err as Error).message || 'export_error') }, 404);
  }
});

factoryApi.delete('/factory/tenants/:tenantId', async (c) => {
  const tenantId = c.req.param('tenantId');
  const check = await requireGrant(c, tenantId, 'tenant:offboard', `tenant:${tenantId}`);
  if (!check.ok) return c.json({ error: 'forbidden', reason: check.reason }, 403);
  const body = (await c.req.json().catch(() => null)) as { confirmTenantId?: string } | null;
  if (!body?.confirmTenantId) return c.json({ error: 'confirmation_required' }, 400);
  try {
    const out = await offboardTenant(c.env, {
      tenantId,
      actorId: c.get('factoryUser').id,
      confirmTenantId: body.confirmTenantId,
    });
    return c.json(out);
  } catch (err) {
    return c.json({ error: String((err as Error).message || 'offboard_error') }, 400);
  }
});

/** L2: Cross-tenant ops health view — strictly super-admin only. */
factoryApi.get('/factory/ops/health', async (c) => {
  const auth = await superAdminSession(c.env, c.req.header('authorization'));
  if ('errorStatus' in auth) return c.json(superAdminErrorBody(auth.errorStatus), auth.errorStatus);
  const health = await getCrossTenantOpsView(c.env);
  return c.json(health);
});

factoryApi.get('/factory/ops/apps', async (c) => {
  const auth = await superAdminSession(c.env, c.req.header('authorization'));
  if ('errorStatus' in auth) return c.json(superAdminErrorBody(auth.errorStatus), auth.errorStatus);
  const apps = await getCrossTenantAppsView(c.env);
  return c.json(apps);
});

/** Wave 2A: bulk rewrap of legacy vault ciphertexts — strictly super-admin only. */
factoryApi.post('/factory/ops/vault/rewrap', async (c) => {
  const auth = await superAdminSession(c.env, c.req.header('authorization'));
  if ('errorStatus' in auth) return c.json(superAdminErrorBody(auth.errorStatus), auth.errorStatus);
  try {
    const report = await rewrapLegacySecrets(c.env.DB, c.env);
    return c.json(report);
  } catch (err) {
    return c.json({ error: String((err as Error).message || 'vault_rewrap_error') }, 400);
  }
});

/** Wave 2A: mint an operational ntk_ node token — plaintext is returned exactly once. */
factoryApi.post('/factory/ops/nodes/:nodeId/tokens', async (c) => {
  const auth = await superAdminSession(c.env, c.req.header('authorization'));
  if ('errorStatus' in auth) return c.json(superAdminErrorBody(auth.errorStatus), auth.errorStatus);
  const body = (await c.req.json().catch(() => null)) as {
    tenantId?: string | null;
    projectIds?: string[] | null;
    label?: string | null;
    expiresAt?: number | null;
  } | null;
  const projectIds = body?.projectIds ?? null;
  if (projectIds !== null && (!Array.isArray(projectIds) || projectIds.some((id) => typeof id !== 'string'))) {
    return c.json({ error: 'bad_project_ids' }, 400);
  }
  if (body?.expiresAt != null && (!Number.isFinite(body.expiresAt) || body.expiresAt <= 0)) {
    return c.json({ error: 'bad_expires_at' }, 400);
  }
  try {
    const minted = await mintNodeToken(c.env, {
      nodeId: c.req.param('nodeId'),
      tenantId: body?.tenantId ?? null,
      projectIds,
      label: body?.label ?? null,
      expiresAt: body?.expiresAt ?? null,
      createdBy: auth.user.id,
    });
    return c.json(
      {
        token: minted.token,
        record: {
          id: minted.id,
          nodeId: minted.nodeId,
          tenantId: minted.tenantId,
          projectIds: minted.projectIds,
          label: minted.label,
          createdAt: minted.createdAt,
          lastUsedAt: null,
          expiresAt: minted.expiresAt,
          revokedAt: null,
        },
      },
      201,
    );
  } catch (err) {
    return c.json({ error: String((err as Error).message || 'node_token_mint_error') }, 400);
  }
});

/** Wave 2A: list a node's operational tokens without ever exposing token hashes. */
factoryApi.get('/factory/ops/nodes/:nodeId/tokens', async (c) => {
  const auth = await superAdminSession(c.env, c.req.header('authorization'));
  if ('errorStatus' in auth) return c.json(superAdminErrorBody(auth.errorStatus), auth.errorStatus);
  const tokens = await listNodeTokens(c.env, c.req.param('nodeId'));
  return c.json({ tokens });
});

/** Wave 2A: revoke one operational node token. */
factoryApi.delete('/factory/ops/nodes/:nodeId/tokens/:tokenId', async (c) => {
  const auth = await superAdminSession(c.env, c.req.header('authorization'));
  if ('errorStatus' in auth) return c.json(superAdminErrorBody(auth.errorStatus), auth.errorStatus);
  const nodeId = c.req.param('nodeId');
  const tokenId = c.req.param('tokenId');
  const existing = (await listNodeTokens(c.env, nodeId)).find((token) => token.id === tokenId);
  if (!existing) return c.json({ error: 'not_found' }, 404);
  const revoked = await revokeNodeToken(c.env, tokenId, nodeId);
  return c.json({ ok: true, revoked, token: { ...existing, revokedAt: revoked ? Math.floor(Date.now() / 1000) : existing.revokedAt } });
});

/** A4: Transfer a departing principal's ownership and active grants within a tenant. */
factoryApi.post('/factory/tenants/:tenantId/transfer-ownership', async (c) => {
  const tenantId = c.req.param('tenantId');
  const check = await requireGrant(c, tenantId, 'tenant:transfer', `tenant:${tenantId}`);
  if (!check.ok) return c.json({ error: 'forbidden', reason: check.reason }, 403);
  const body = (await c.req.json().catch(() => null)) as {
    fromUserId?: string;
    toUserId?: string;
    removeFromTenant?: boolean;
  } | null;
  if (!body?.fromUserId || !body?.toUserId) return c.json({ error: 'bad_request' }, 400);
  try {
    const out = await transferPrincipalOwnership(c.env, {
      tenantId,
      fromUserId: body.fromUserId,
      toUserId: body.toUserId,
      actorId: c.get('factoryUser').id,
      removeFromTenant: body.removeFromTenant,
    });
    return c.json(out);
  } catch (err) {
    return c.json({ error: String((err as Error).message || 'transfer_error') }, 400);
  }
});

/** D6: Outbound judge verifier endpoint for external writes and client-facing messages. */
factoryApi.post('/factory/tenants/:tenantId/outbound-judge', async (c) => {
  const tenantId = c.req.param('tenantId');
  const check = await requireGrant(c, tenantId, 'connector:read', `tenant:${tenantId}`);
  if (!check.ok) return c.json({ error: 'forbidden', reason: check.reason }, 403);
  const body = (await c.req.json().catch(() => null)) as {
    operation?: string;
    resource?: string;
    payload?: unknown;
    blockedPatterns?: string[];
  } | null;
  if (!body?.operation || !body?.resource) return c.json({ error: 'bad_request' }, 400);
  const verdict = await evaluateOutboundJudge({
    operation: body.operation,
    resource: body.resource,
    payload: body.payload,
    blockedPatterns: body.blockedPatterns,
  });
  return c.json(verdict);
});

/** L1: Staged chassis rollout canary check — strictly super-admin only. */
factoryApi.post('/factory/ops/chassis-canary', async (c) => {
  const header = c.req.header('authorization') ?? '';
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  if (!token) return c.json({ error: 'unauthorized' }, 401);
  const user = await sessionUser(c.env, token);
  if (!user) return c.json({ error: 'unauthorized' }, 401);
  if (!isSuperAdmin(user)) return c.json({ error: 'forbidden' }, 403);
  const body = (await c.req.json().catch(() => null)) as { targetChassisVersion?: string; sampleLimit?: number } | null;
  if (!body?.targetChassisVersion) return c.json({ error: 'target_chassis_version_required' }, 400);
  const runtimeAdapter = createProductionAppRuntimeAdapter(c.env);
  const report = await runChassisCanaryCheck(c.env, {
    targetChassisVersion: body.targetChassisVersion,
    sampleLimit: body.sampleLimit,
    runtimeAdapter,
  });
  return c.json({ ...report, runtimeBound: runtimeAdapter.runtimeBound });
});

/* ==================== Complete Control-Plane Surface (P2, P3, P4, P5, P8, P10) ==================== */

factoryApi.get('/factory/tenants/:tenantId/roles', async (c) => {
  const tenantId = c.req.param('tenantId');
  const check = await requireGrant(c, tenantId, 'grant:read', `tenant:${tenantId}`);
  if (!check.ok) return c.json({ error: 'forbidden', reason: check.reason }, 403);
  const { results } = await c.env.DB.prepare(
    `SELECT id, tenant_id, name, grants_json, is_default, created_at
       FROM roles WHERE tenant_id = ? OR tenant_id IS NULL ORDER BY is_default DESC, name ASC`,
  )
    .bind(tenantId)
    .all();
  return c.json({ roles: results ?? [] });
});

factoryApi.post('/factory/tenants/:tenantId/roles', async (c) => {
  const tenantId = c.req.param('tenantId');
  const check = await requireGrant(c, tenantId, 'grant:write', `tenant:${tenantId}`);
  if (!check.ok) return c.json({ error: 'forbidden', reason: check.reason }, 403);
  const body = (await c.req.json().catch(() => null)) as { name?: string; grants?: GrantRule[] } | null;
  if (!body?.name || !Array.isArray(body.grants)) return c.json({ error: 'bad_request' }, 400);
  try {
    const role = await createTenantRole(c.env, { tenantId, name: body.name, grants: body.grants });
    return c.json({ role }, 201);
  } catch (err) {
    return c.json({ error: String((err as Error).message || 'role_error') }, 400);
  }
});

factoryApi.post('/factory/tenants/:tenantId/memberships', async (c) => {
  const tenantId = c.req.param('tenantId');
  const check = await requireGrant(c, tenantId, 'grant:write', `tenant:${tenantId}`);
  if (!check.ok) return c.json({ error: 'forbidden', reason: check.reason }, 403);
  const body = (await c.req.json().catch(() => null)) as { userId?: string; roleId?: string } | null;
  if (!body?.userId || !body.roleId) return c.json({ error: 'bad_request' }, 400);
  await assignTenantRole(c.env, { tenantId, userId: body.userId, roleId: body.roleId });
  return c.json({ ok: true }, 201);
});

factoryApi.post('/factory/tenants/:tenantId/grants', async (c) => {
  const tenantId = c.req.param('tenantId');
  const check = await requireGrant(c, tenantId, 'grant:write', `tenant:${tenantId}`);
  if (!check.ok) return c.json({ error: 'forbidden', reason: check.reason }, 403);
  const body = (await c.req.json().catch(() => null)) as {
    principalType?: PrincipalType;
    principalId?: string;
    operationPattern?: string;
    resourceSelector?: string;
    effect?: GrantEffect;
    constraints?: GrantConstraints;
    expiresInSeconds?: number;
  } | null;
  if (!body?.principalType || !body.principalId || !body.operationPattern) return c.json({ error: 'bad_request' }, 400);
  const grant = await createDirectGrant(c.env, {
    tenantId,
    principalType: body.principalType,
    principalId: body.principalId,
    operationPattern: body.operationPattern,
    resourceSelector: body.resourceSelector,
    effect: body.effect,
    constraints: body.constraints,
    expiresInSeconds: body.expiresInSeconds,
    grantedBy: c.get('factoryUser').id,
  });
  return c.json({ grant }, 201);
});

factoryApi.delete('/factory/tenants/:tenantId/grants/:grantId', async (c) => {
  const tenantId = c.req.param('tenantId');
  const grantId = c.req.param('grantId');
  const check = await requireGrant(c, tenantId, 'grant:write', `grant:${grantId}`);
  if (!check.ok) return c.json({ error: 'forbidden', reason: check.reason }, 403);
  const owned = await c.env.DB.prepare(`SELECT id FROM grants WHERE id = ? AND tenant_id = ?`).bind(grantId, tenantId).first();
  if (!owned) return c.json({ error: 'grant_not_found' }, 404);
  await revokeDirectGrant(c.env, grantId);
  return c.json({ ok: true });
});

factoryApi.post('/factory/tenants/:tenantId/operator-grants', async (c) => {
  const tenantId = c.req.param('tenantId');
  const check = await requireGrant(c, tenantId, 'grant:write', `tenant:${tenantId}`);
  if (!check.ok) return c.json({ error: 'forbidden', reason: check.reason }, 403);
  const body = (await c.req.json().catch(() => null)) as {
    operatorUserId?: string;
    scope?: OperatorScope;
    reason?: string;
    ttlSeconds?: number;
  } | null;
  if (!body?.operatorUserId || !body.scope || !body.reason || !body.ttlSeconds) return c.json({ error: 'bad_request' }, 400);
  try {
    const grant = await grantOperatorAccess(c.env, {
      tenantId,
      operatorUserId: body.operatorUserId,
      scope: body.scope,
      reason: body.reason,
      ttlSeconds: body.ttlSeconds,
      grantedBy: c.get('factoryUser').id,
    });
    return c.json({ grant }, 201);
  } catch (err) {
    return c.json({ error: String((err as Error).message || 'operator_grant_error') }, 400);
  }
});

factoryApi.delete('/factory/tenants/:tenantId/operator-grants/:grantId', async (c) => {
  const tenantId = c.req.param('tenantId');
  const grantId = c.req.param('grantId');
  const check = await requireGrant(c, tenantId, 'grant:write', `operator_grant:${grantId}`);
  if (!check.ok) return c.json({ error: 'forbidden', reason: check.reason }, 403);
  const owned = await c.env.DB.prepare(`SELECT id FROM operator_grants WHERE id = ? AND tenant_id = ?`).bind(grantId, tenantId).first();
  if (!owned) return c.json({ error: 'operator_grant_not_found' }, 404);
  await revokeOperatorAccess(c.env, grantId);
  return c.json({ ok: true });
});

factoryApi.post('/factory/tenants/:tenantId/artifacts/:id/invoke', async (c) => {
  const tenantId = c.req.param('tenantId');
  const artifactId = c.req.param('id');
  const user = c.get('factoryUser');
  const body = (await c.req.json().catch(() => null)) as {
    slot?: AppSlot;
    operation?: string;
    resource?: string;
    input?: unknown;
  } | null;
  if (!body?.operation) return c.json({ error: 'operation_required' }, 400);
  const grants = await resolvePrincipalGrants(c.env, tenantId, 'human', user.id);
  const out = await invokePortalAppOperation(c.env, {
    tenantId,
    artifactId,
    slot: body.slot === 'preview' ? 'preview' : 'production',
    operation: body.operation,
    resource: body.resource || `artifact:${artifactId}`,
    input: body.input ?? {},
    principalType: 'human',
    principalId: user.id,
    callerGrants: grants,
    runtimeAdapter: createProductionAppRuntimeAdapter(c.env),
  });
  return c.json(out, out.ok ? 200 : out.error?.startsWith('forbidden') ? 403 : 400);
});

factoryApi.get('/factory/tenants/:tenantId/connectors', async (c) => {
  const tenantId = c.req.param('tenantId');
  const check = await requireGrant(c, tenantId, 'connector:read', `tenant:${tenantId}`);
  if (!check.ok) return c.json({ error: 'forbidden', reason: check.reason }, 403);
  const { results } = await c.env.DB.prepare(
    `SELECT id, slug, name, auth_kind, base_url, definition_json, created_at FROM connectors WHERE tenant_id = ? ORDER BY created_at DESC`,
  )
    .bind(tenantId)
    .all();
  return c.json({ connectors: results ?? [] });
});

factoryApi.get('/factory/tenants/:tenantId/bindings', async (c) => {
  const tenantId = c.req.param('tenantId');
  const check = await requireGrant(c, tenantId, 'connector:read', `tenant:${tenantId}`);
  if (!check.ok) return c.json({ error: 'forbidden', reason: check.reason }, 403);
  const { results } = await c.env.DB.prepare(
    `SELECT id, project_id, connector_id, label, status, created_at FROM connector_bindings WHERE tenant_id = ? ORDER BY created_at DESC`,
  )
    .bind(tenantId)
    .all();
  return c.json({ bindings: results ?? [] });
});

factoryApi.post('/factory/tenants/:tenantId/connectors/generate/openapi', async (c) => {
  const tenantId = c.req.param('tenantId');
  const check = await requireGrant(c, tenantId, 'connector:write', `tenant:${tenantId}`);
  if (!check.ok) return c.json({ error: 'forbidden', reason: check.reason }, 403);
  const body = (await c.req.json().catch(() => null)) as {
    slug?: string;
    name?: string;
    authKind?: ConnectorAuthKind;
    spec?: OpenApiSpecLike;
    allowOperations?: string[];
    maxOperations?: number;
    register?: boolean;
  } | null;
  if (!body?.slug || !body.name || !body.spec) return c.json({ error: 'bad_request' }, 400);
  try {
    const generated = generateConnectorFromOpenApi(body.spec, {
      slug: body.slug,
      name: body.name,
      allowOperations: body.allowOperations,
      maxOperations: body.maxOperations,
    });
    let connectorId: string | null = null;
    if (body.register) {
      connectorId = await registerConnector(c.env, {
        tenantId,
        slug: body.slug,
        name: body.name,
        authKind: body.authKind ?? 'bearer',
        baseUrl: generated.baseUrl,
        definition: generated.definition,
        createdBy: c.get('factoryUser').id,
      });
    }
    return c.json({ ...generated, connectorId }, 201);
  } catch (err) {
    return c.json({ error: String((err as Error).message || 'openapi_generate_error') }, 400);
  }
});

factoryApi.post('/factory/tenants/:tenantId/connectors/generate/graphql', async (c) => {
  const tenantId = c.req.param('tenantId');
  const check = await requireGrant(c, tenantId, 'connector:write', `tenant:${tenantId}`);
  if (!check.ok) return c.json({ error: 'forbidden', reason: check.reason }, 403);
  const body = (await c.req.json().catch(() => null)) as {
    slug?: string;
    name?: string;
    baseUrl?: string;
    schemaSdl?: string;
    allowFields?: string[];
    maxOperations?: number;
  } | null;
  if (!body?.slug || !body.name || !body.baseUrl || !body.schemaSdl) return c.json({ error: 'bad_request' }, 400);
  try {
    const generated = generateConnectorFromGraphQL(body.schemaSdl, {
      slug: body.slug,
      name: body.name,
      baseUrl: body.baseUrl,
      allowFields: body.allowFields,
      maxOperations: body.maxOperations,
    });
    return c.json(generated, 201);
  } catch (err) {
    return c.json({ error: String((err as Error).message || 'graphql_generate_error') }, 400);
  }
});

factoryApi.post('/factory/tenants/:tenantId/mcp-wrappers', async (c) => {
  const tenantId = c.req.param('tenantId');
  const check = await requireGrant(c, tenantId, 'connector:write', `tenant:${tenantId}`);
  if (!check.ok) return c.json({ error: 'forbidden', reason: check.reason }, 403);
  const body = (await c.req.json().catch(() => null)) as {
    slug?: string;
    hostingMode?: McpHostingMode;
    endpointUrl?: string | null;
    allowedTools?: string[];
    schemaObject?: unknown;
    egressConsent?: boolean;
  } | null;
  if (!body?.slug || !body.hostingMode || !body.allowedTools) return c.json({ error: 'bad_request' }, 400);
  try {
    const wrapper = await registerMcpWrapper(c.env, {
      tenantId,
      slug: body.slug,
      hostingMode: body.hostingMode,
      endpointUrl: body.endpointUrl,
      allowedTools: body.allowedTools,
      schemaObject: body.schemaObject ?? {},
      egressConsentBy: body.egressConsent ? c.get('factoryUser').id : null,
    });
    return c.json({ wrapper }, 201);
  } catch (err) {
    return c.json({ error: String((err as Error).message || 'mcp_wrapper_error') }, 400);
  }
});

factoryApi.post('/factory/tenants/:tenantId/ingress', async (c) => {
  const tenantId = c.req.param('tenantId');
  const check = await requireGrant(c, tenantId, 'connector:write', `tenant:${tenantId}`);
  if (!check.ok) return c.json({ error: 'forbidden', reason: check.reason }, 403);
  const body = (await c.req.json().catch(() => null)) as {
    projectId?: string;
    kind?: IngressKind;
    slug?: string;
    secret?: string;
    targetArtifactId?: string;
    targetOperation?: string;
  } | null;
  if (!body?.kind || !body.slug) return c.json({ error: 'bad_request' }, 400);
  try {
    const endpoint = await registerIngressEndpoint(c.env, {
      tenantId,
      projectId: body.projectId,
      kind: body.kind,
      slug: body.slug,
      secret: body.secret,
      targetArtifactId: body.targetArtifactId,
      targetOperation: body.targetOperation,
    });
    return c.json({ endpoint }, 201);
  } catch (err) {
    return c.json({ error: String((err as Error).message || 'ingress_error') }, 400);
  }
});

factoryApi.post('/factory/tenants/:tenantId/bindings/:bindingId/health', async (c) => {
  const tenantId = c.req.param('tenantId');
  const bindingId = c.req.param('bindingId');
  const check = await requireGrant(c, tenantId, 'connector:write', `binding:${bindingId}`);
  if (!check.ok) return c.json({ error: 'forbidden', reason: check.reason }, 403);
  const body = (await c.req.json().catch(() => null)) as {
    projectId?: string;
    ok?: boolean;
    authExpired?: boolean;
    quotaExceeded?: boolean;
    errorRate?: number;
    error?: string;
  } | null;
  if (typeof body?.ok !== 'boolean') return c.json({ error: 'ok_boolean_required' }, 400);
  const res = await recordConnectorHealthCheck(c.env, {
    tenantId,
    projectId: body.projectId,
    bindingId,
    ok: body.ok,
    authExpired: body.authExpired,
    quotaExceeded: body.quotaExceeded,
    errorRate: body.errorRate,
    error: body.error,
  });
  return c.json(res);
});

factoryApi.post('/factory/tenants/:tenantId/automations/:id/replay', async (c) => {
  const tenantId = c.req.param('tenantId');
  const automationId = c.req.param('id');
  const check = await requireGrant(c, tenantId, 'automation:read', `automation:${automationId}`);
  if (!check.ok) return c.json({ error: 'forbidden', reason: check.reason }, 403);
  const row = await c.env.DB.prepare(`SELECT dag_json, project_id, trigger_source, trigger_event_type FROM automations WHERE id = ? AND tenant_id = ?`)
    .bind(automationId, tenantId)
    .first<{ dag_json: string; project_id: string | null; trigger_source: string; trigger_event_type: string }>();
  if (!row) return c.json({ error: 'automation_not_found' }, 404);
  const body = (await c.req.json().catch(() => ({}))) as {
    payload?: Record<string, unknown>;
    trustTier?: 'trusted' | 'untrusted';
    mockApprovals?: Record<string, boolean>;
  } | null;
  const dag = JSON.parse(row.dag_json || '{"steps":[]}') as AutomationDag;
  const result = await replayAutomationDryRun(
    dag,
    {
      tenantId,
      projectId: row.project_id,
      source: row.trigger_source,
      eventType: row.trigger_event_type,
      trustTier: body?.trustTier ?? 'trusted',
      payload: body?.payload ?? {},
    },
    { mockApprovals: body?.mockApprovals, adapters: createProductionAutomationAdapters(c.env) },
  );
  return c.json(result);
});

factoryApi.get('/factory/tenants/:tenantId/automations/:id/runs', async (c) => {
  const tenantId = c.req.param('tenantId');
  const automationId = c.req.param('id');
  const check = await requireGrant(c, tenantId, 'automation:read', `automation:${automationId}`);
  if (!check.ok) return c.json({ error: 'forbidden', reason: check.reason }, 403);
  const { results } = await c.env.DB.prepare(
    `SELECT id, event_id, status, paused_step_id, error, started_at, finished_at
       FROM automation_runs WHERE tenant_id = ? AND automation_id = ? ORDER BY started_at DESC LIMIT 50`,
  )
    .bind(tenantId, automationId)
    .all();
  return c.json({ runs: results ?? [] });
});

factoryApi.get('/factory/tenants/:tenantId/review-policies', async (c) => {
  const tenantId = c.req.param('tenantId');
  const check = await requireGrant(c, tenantId, 'change:read', `tenant:${tenantId}`);
  if (!check.ok) return c.json({ error: 'forbidden', reason: check.reason }, 403);
  const policies = await listReviewPolicies(c.env, { tenantId, projectId: c.req.query('projectId') || null });
  return c.json({ policies });
});

factoryApi.post('/factory/tenants/:tenantId/review-policies', async (c) => {
  const tenantId = c.req.param('tenantId');
  const check = await requireGrant(c, tenantId, 'change:policy', `tenant:${tenantId}`);
  if (!check.ok) return c.json({ error: 'forbidden', reason: check.reason }, 403);
  const body = (await c.req.json().catch(() => null)) as {
    projectId?: string | null;
    priority?: number;
    name?: string;
    conditions?: PolicyConditions;
    route?: ReviewRoute;
    enabled?: boolean;
  } | null;
  if (!body?.name || !body.route || typeof body.priority !== 'number') return c.json({ error: 'bad_request' }, 400);
  const policy = await saveReviewPolicy(c.env, {
    tenantId,
    projectId: body.projectId ?? null,
    priority: body.priority,
    name: body.name,
    conditions: body.conditions ?? {},
    route: body.route,
    enabled: body.enabled,
  });
  return c.json({ policy }, 201);
});

factoryApi.get('/factory/tenants/:tenantId/meter/summary', async (c) => {
  const tenantId = c.req.param('tenantId');
  const check = await requireGrant(c, tenantId, 'meter:read', `tenant:${tenantId}`);
  if (!check.ok) return c.json({ error: 'forbidden', reason: check.reason }, 403);
  const [servingCents, variableCents] = await Promise.all([
    summarizeSpendCents(c.env, { scopeType: 'tenant', scopeId: tenantId, costClass: 'serving' }),
    summarizeSpendCents(c.env, { scopeType: 'tenant', scopeId: tenantId, costClass: 'variable' }),
  ]);
  return c.json({ tenantId, servingCents, variableCents, totalCents: servingCents + variableCents });
});

factoryApi.post('/factory/tenants/:tenantId/budgets', async (c) => {
  const tenantId = c.req.param('tenantId');
  const check = await requireGrant(c, tenantId, 'meter:write', `tenant:${tenantId}`);
  if (!check.ok) return c.json({ error: 'forbidden', reason: check.reason }, 403);
  const body = (await c.req.json().catch(() => null)) as {
    id?: string;
    scopeType?: ScopeType;
    scopeId?: string;
    costClass?: CostClass;
    period?: BudgetPeriod;
    limitCents?: number;
    onLimit?: BudgetAction;
    enabled?: boolean;
  } | null;
  if (!body?.scopeType || !body.scopeId || !body.costClass || !body.period || typeof body.limitCents !== 'number' || !body.onLimit) {
    return c.json({ error: 'bad_request' }, 400);
  }
  if (body.scopeType === 'tenant' && body.scopeId !== tenantId) return c.json({ error: 'forbidden' }, 403);
  if (body.scopeType === 'project') {
    const owned = await c.env.DB.prepare(`SELECT id FROM projects WHERE id = ? AND tenant_id = ?`).bind(body.scopeId, tenantId).first();
    if (!owned) return c.json({ error: 'project_not_found' }, 404);
  }
  const id = await upsertBudgetPolicy(c.env, {
    id: body.id,
    scopeType: body.scopeType,
    scopeId: body.scopeId,
    costClass: body.costClass,
    period: body.period,
    limitCents: body.limitCents,
    onLimit: body.onLimit,
    enabled: body.enabled,
  });
  return c.json({ id }, 201);
});

factoryApi.get('/factory/tenants/:tenantId/budgets', async (c) => {
  const tenantId = c.req.param('tenantId');
  const check = await requireGrant(c, tenantId, 'meter:read', `tenant:${tenantId}`);
  if (!check.ok) return c.json({ error: 'forbidden', reason: check.reason }, 403);
  const { results } = await c.env.DB.prepare(
    `SELECT id, scope_type, scope_id, cost_class, period, limit_cents, on_limit, enabled, created_at, updated_at
       FROM budget_policies
      WHERE (scope_type = 'tenant' AND scope_id = ?)
         OR (scope_type = 'project' AND scope_id IN (SELECT id FROM projects WHERE tenant_id = ?))
      ORDER BY scope_type DESC, updated_at DESC`,
  )
    .bind(tenantId, tenantId)
    .all();
  return c.json({ budgets: results ?? [] });
});

factoryApi.get('/factory/tenants/:tenantId/breakers', async (c) => {
  const tenantId = c.req.param('tenantId');
  const check = await requireGrant(c, tenantId, 'meter:read', `tenant:${tenantId}`);
  if (!check.ok) return c.json({ error: 'forbidden', reason: check.reason }, 403);
  const { results } = await c.env.DB.prepare(
    `SELECT scope_type, scope_id, trip_kind, reason, tripped_at, reset_at
       FROM breaker_states
      WHERE reset_at IS NULL
        AND ((scope_type = 'tenant' AND scope_id = ?)
          OR (scope_type = 'project' AND scope_id IN (SELECT id FROM projects WHERE tenant_id = ?)))
      ORDER BY tripped_at DESC`,
  )
    .bind(tenantId, tenantId)
    .all();
  return c.json({ breakers: results ?? [] });
});

factoryApi.post('/factory/tenants/:tenantId/breakers/:scopeType/:scopeId/reset', async (c) => {
  const tenantId = c.req.param('tenantId');
  const scopeType = c.req.param('scopeType') as ScopeType;
  const scopeId = c.req.param('scopeId');
  const check = await requireGrant(c, tenantId, 'meter:write', `breaker:${scopeType}:${scopeId}`);
  if (!check.ok) return c.json({ error: 'forbidden', reason: check.reason }, 403);
  if (scopeType === 'tenant' && scopeId !== tenantId) return c.json({ error: 'forbidden' }, 403);
  if (scopeType === 'project') {
    const owned = await c.env.DB.prepare(`SELECT id FROM projects WHERE id = ? AND tenant_id = ?`).bind(scopeId, tenantId).first();
    if (!owned) return c.json({ error: 'project_not_found' }, 404);
  }
  await resetBreaker(c.env, scopeType, scopeId, c.get('factoryUser').id);
  return c.json({ ok: true });
});
