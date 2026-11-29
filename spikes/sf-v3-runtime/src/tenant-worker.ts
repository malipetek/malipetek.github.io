/**
 * Dynamic tenant worker module, loaded through the WorkerLoader binding.
 *
 * `globalOutbound: null` is the whole point: the dynamic isolate has ZERO
 * direct egress. Any fetch/connect it attempts fails inside workerd; the only
 * way it can reach the world is RPC back through the supervisor that loaded
 * it (mediated + grant-checked). This module is deliberately string-source —
 * WorkerLoader takes modules as source text, and the test can import the same
 * source via a data: URL to prove it executes.
 *
 * Kept free of `cloudflare:*` imports so Node can import this file directly.
 */

export interface TenantWorkerParams {
  tenantId: string;
  /** app-level props surfaced to the isolate as env.APP_PROPS */
  props?: Record<string, unknown>;
}

/** The ESM source of the tenant worker's main module. */
export function tenantWorkerSource(): string {
  return `export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    // No outbound fetch/connect exists here: the isolate was loaded with
    // globalOutbound = null. Everything it needs arrives over RPC/env.
    if (url.pathname === '/whoami') {
      return Response.json({
        tenant: env.TENANT_ID ?? null,
        props: env.APP_PROPS ?? null,
        egress: 'mediated-rpc-only',
      });
    }
    return new Response('tenant worker', { status: 200 });
  },
};
`;
}

/**
 * The WorkerLoaderWorkerCode descriptor handed to env.TENANT_WORKERS.get().
 * compatibilityDate must track the host worker's; globalOutbound is null so
 * the dynamic worker cannot open ANY outbound connection by itself.
 */
export function buildTenantWorkerCode(params: TenantWorkerParams): WorkerLoaderWorkerCode {
  return {
    compatibilityDate: '2026-09-01',
    mainModule: 'tenant.js',
    modules: { 'tenant.js': tenantWorkerSource() },
    env: {
      TENANT_ID: params.tenantId,
      APP_PROPS: params.props ?? null,
    },
    globalOutbound: null,
  };
}
