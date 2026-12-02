/*
 * Phase 4 — Authenticated Per-App MCP Server (B9).
 *
 * Exposes any internal Portal App's declared release operations as a standard
 * JSON-RPC 2.0 MCP server (`initialize`, `tools/list`, `tools/call`). Every
 * `tools/call` routes straight through `invokePortalAppOperation` (B3/B4), so
 * external agents (the client's ChatGPT, Claude, or Harness) inherit identical
 * P2 grant checks, zero direct egress, isolated storage, operation logs, and
 * P10 serving-compute metering.
 */
import type { Env } from './shared.ts';
import type { GrantRule, PrincipalType } from './grants.ts';
import {
  getArtifact,
  invokePortalAppOperation,
  type AppOperationDef,
  type AppRuntimeAdapter,
  type AppSlot,
} from './portalApps.ts';

export interface McpRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

export interface McpRpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string };
}

/** Load the active release's declared operations for one Portal App slot. */
async function loadSlotOperations(
  env: Pick<Env, 'DB'>,
  tenantId: string,
  artifactId: string,
  releaseId: string,
): Promise<AppOperationDef[]> {
  const row = await env.DB.prepare(
    `SELECT operations_json FROM artifact_releases WHERE id = ? AND artifact_id = ? AND tenant_id = ?`,
  )
    .bind(releaseId, artifactId, tenantId)
    .first<{ operations_json: string }>();
  if (!row) return [];
  try {
    const parsed = JSON.parse(row.operations_json || '[]');
    return Array.isArray(parsed) ? (parsed as AppOperationDef[]) : [];
  } catch {
    return [];
  }
}

/** Handle one JSON-RPC 2.0 MCP request against a tenant's internal Portal App. */
export async function handleAppMcpRequest(
  env: Env,
  input: {
    tenantId: string;
    artifactId: string;
    slot?: AppSlot;
    principalType: PrincipalType;
    principalId: string;
    callerGrants: GrantRule[];
    runtimeAdapter: AppRuntimeAdapter;
    rpc: McpRpcRequest;
  },
): Promise<McpRpcResponse> {
  const id = input.rpc.id ?? null;
  const method = input.rpc.method ?? '';

  const artifact = await getArtifact(env, input.tenantId, input.artifactId);
  if (!artifact || artifact.mode !== 'portal_app' || artifact.visibility !== 'internal') {
    return { jsonrpc: '2.0', id, error: { code: -32004, message: 'portal_app_not_found' } };
  }

  const slot: AppSlot = input.slot ?? 'production';
  const releaseId = slot === 'preview' ? artifact.previewReleaseId : artifact.productionReleaseId;
  if (!releaseId) {
    return { jsonrpc: '2.0', id, error: { code: -32002, message: `no_active_release:${slot}` } };
  }

  if (method === 'initialize') {
    return {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: '2025-03-26',
        serverInfo: { name: `ptech-app-${artifact.slug}`, version: artifact.chassisVersion },
        capabilities: { tools: { listChanged: false } },
      },
    };
  }

  if (method === 'tools/list') {
    const ops = await loadSlotOperations(env, input.tenantId, artifact.id, releaseId);
    return {
      jsonrpc: '2.0',
      id,
      result: {
        tools: ops.map((op) => ({
          name: op.name,
          description: op.description ?? `${artifact.name}: ${op.name} (${op.effect})`,
          inputSchema: op.inputSchema ?? { type: 'object', properties: {} },
          annotations: { readOnlyHint: op.effect === 'read' },
        })),
      },
    };
  }

  if (method === 'tools/call') {
    const params = input.rpc.params ?? {};
    const toolName = typeof params.name === 'string' ? params.name.trim() : '';
    if (!toolName) {
      return { jsonrpc: '2.0', id, error: { code: -32602, message: 'tool_name_required' } };
    }
    const args = (params.arguments ?? {}) as Record<string, unknown>;
    const resource = typeof params.resource === 'string' ? params.resource : `app:${artifact.slug}/${toolName}`;

    const out = await invokePortalAppOperation(env, {
      tenantId: input.tenantId,
      artifactId: artifact.id,
      slot,
      operation: toolName,
      resource,
      input: args,
      principalType: input.principalType,
      principalId: input.principalId,
      callerGrants: input.callerGrants,
      runtimeAdapter: input.runtimeAdapter,
    });

    if (!out.ok) {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          isError: true,
          content: [{ type: 'text', text: out.error ?? 'operation_failed' }],
        },
      };
    }

    return {
      jsonrpc: '2.0',
      id,
      result: {
        isError: false,
        structuredContent: out.data ?? {},
        content: [{ type: 'text', text: JSON.stringify(out.data ?? {}) }],
      },
    };
  }

  return { jsonrpc: '2.0', id, error: { code: -32601, message: `method_not_found:${method}` } };
}
