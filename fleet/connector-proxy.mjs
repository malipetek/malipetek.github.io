/*
 * B7 mediated connector proxy — the fleet-side client.
 *
 * When a run is not trusted with raw client secrets (the portal answers 403
 * on /node/runs/:id/credentials, the claim carries denyUntrustedCredentials,
 * or the node sets DENY_UNTRUSTED_NODE_CREDENTIALS=1), the agent never sees a
 * vault value. Instead it calls the portal's mediated endpoint,
 *
 *   POST /node/runs/:runId/connector-proxy
 *   Authorization: Bearer <rtk_ run token>
 *   { connectorId, operation, input, dryRun }
 *
 * which executes the connector operation server-side, in the run's name, with
 * the secrets never leaving the Worker. The bearer is the ephemeral per-run
 * rtk_ token — never the node's long-lived ntk_ credential — so a leaked
 * executor environment dies with its run.
 *
 * The body carries both the public names (connectorId, input) and the
 * Worker's wire names (bindingId, params) so a caller speaking either
 * vocabulary is understood.
 */

/** The env vars a mediated run's executor environment exposes. */
export const PROXY_URL_ENV = 'PTECH_CONNECTOR_PROXY_URL';
export const RUN_TOKEN_ENV = 'PTECH_RUN_TOKEN';

/**
 * The connector-proxy environment for one run: the mediated endpoint's URL
 * and the run's ephemeral token. Null when there is no run token — a legacy
 * server that mints no rtk_ cannot mediate, and nothing must fall back to
 * exposing the node's long-lived token instead.
 *
 * @param {{ endpoint: string }} config - node config (endpoint has no trailing slash).
 * @param {{ runId?: number, runToken?: string }} claim - the claimed run.
 * @returns {{ PTECH_CONNECTOR_PROXY_URL: string, PTECH_RUN_TOKEN: string } | null}
 */
export function connectorProxyEnv(config, claim) {
  if (!claim?.runId || typeof claim?.runToken !== 'string' || !claim.runToken) return null;
  return {
    [PROXY_URL_ENV]: `${config.endpoint}/node/runs/${claim.runId}/connector-proxy`,
    [RUN_TOKEN_ENV]: claim.runToken,
  };
}

/**
 * Invoke one connector operation through the portal's mediated proxy.
 *
 * Never throws for an HTTP answer: 200 returns the operation's outcome,
 * 403 (a policy block) returns `{ ok: false, blocked: true }`, anything else
 * `{ ok: false, status }`. Only a network failure or a malformed call throws.
 *
 * @param {object} args
 * @param {string} args.endpoint - the portal API origin, no trailing slash.
 * @param {number} args.runId - the run this call is mediated for.
 * @param {string} args.nodeId - the node holding the run.
 * @param {string} args.runToken - the ephemeral rtk_ token minted for the run.
 * @param {string} args.connectorId - the connector binding (a.k.a. bindingId).
 * @param {string} args.operation - the connector operation to invoke.
 * @param {object} [args.input] - the operation's input parameters.
 * @param {boolean} [args.dryRun] - validate and plan without side effects.
 * @param {string} [args.resource] - the resource the operation acts on.
 * @param {typeof fetch} [args.fetchImpl] - test seam.
 */
export async function invokeConnectorProxy(
  { endpoint, runId, nodeId, runToken, connectorId, operation, input, dryRun, resource, fetchImpl = fetch },
) {
  if (!endpoint || !runId || !runToken) throw new Error('invokeConnectorProxy needs endpoint, runId and runToken');
  if (!connectorId || !operation) throw new Error('invokeConnectorProxy needs connectorId and operation');
  const url = `${endpoint}/node/runs/${runId}/connector-proxy`;
  const body = {
    nodeId,
    // Public vocabulary — what the env vars and the docs name.
    connectorId,
    operation,
    input: input ?? {},
    dryRun: dryRun === true,
    // The Worker's wire names for the same fields.
    bindingId: connectorId,
    params: input && typeof input === 'object' && !Array.isArray(input) ? input : undefined,
    ...(typeof resource === 'string' && resource ? { resource } : {}),
  };
  const res = await fetchImpl(url, {
    method: 'POST',
    headers: { authorization: `Bearer ${runToken}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(60_000),
  });
  const data = await res.json().catch(() => ({}));
  // `status` stays the operation's outcome as the portal names it; the HTTP
  // status is `httpStatus`, so the two never collide.
  if (res.status === 403) return { ok: false, blocked: true, httpStatus: 403, ...data };
  if (!res.ok) return { ok: false, httpStatus: res.status, ...data };
  return { ok: true, httpStatus: res.status, ...data };
}

/**
 * A tiny bridge client bound to one run: what a local bridge process (or the
 * executor itself, reading PTECH_CONNECTOR_PROXY_URL and PTECH_RUN_TOKEN)
 * uses to speak to the mediated proxy without ever seeing the node's ntk_.
 *
 *   const proxy = createRunConnectorProxyClient({ endpoint, runId, nodeId, runToken });
 *   const out = await proxy.invoke({ connectorId: 'shopify', operation: 'orders.list', input: { limit: '5' } });
 *
 * `url`/`token` expose exactly what the child environment carries, so a
 * bridge can hand them to a tool that speaks HTTP itself.
 */
export function createRunConnectorProxyClient({ endpoint, runId, nodeId, runToken, fetchImpl = fetch }) {
  const url = `${endpoint}/node/runs/${runId}/connector-proxy`;
  return {
    url,
    token: runToken,
    invoke: ({ connectorId, operation, input, dryRun, resource } = {}) =>
      invokeConnectorProxy({ endpoint, runId, nodeId, runToken, connectorId, operation, input, dryRun, resource, fetchImpl }),
  };
}
