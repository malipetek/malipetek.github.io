import { cleanSlug } from "../../shared/slugs.ts";
import { isAccountId, isApiTokenRef, isGatewayId, isGatewayModelId } from "./gateway.ts";
import { validateWorkflow, type WorkflowSpec } from "./workflow-shape.ts";

/**
 * The per-bot manifest (plan manifest v0 + the B4 workflow slots).
 * The D1 `bots.manifest` column holds this JSON verbatim. Secrets never live
 * here: `model.apiTokenRef` names a reference only; the gateway token itself
 * lives encrypted in `bot_gateway_credentials`.
 */
export interface BotManifest {
  version: number;
  slug: string;
  name: string;
  role: string;
  description: string;
  /** Any non-empty string; the Familiar icon and the accent derive from it. */
  icon: { seed: string };
  persona: {
    systemPrompt: string;
    greeting: string;
    descriptor: string;
    footerNote?: string;
  };
  starters: string[];
  features: { attachments: boolean };
  model: DemoModelBinding | GatewayModelBinding;
  /** B4: bounded workflow v1 — optional for legacy chat-only bots. */
  workflow?: WorkflowSpec;
  access: "link";
}

export interface DemoModelBinding {
  provider: "cloudflare-workers-ai";
  /** PTech's own Workers AI demo binding (the paid demo path, rate-limited). */
  mode: "demo";
  model: string;
}

export interface GatewayModelBinding {
  provider: "cloudflare-ai-gateway";
  model: string;
  accountId: string;
  gateway: string;
  /** Symbolic, non-secret name. The token is never in the manifest. */
  apiTokenRef: string;
}

/** The subset the browser is allowed to see (no system prompt, no model config). */
export interface PublicBotConfig {
  slug: string;
  name: string;
  role: string;
  greeting: string;
  descriptor: string;
  starters: string[];
  features: { attachments: boolean };
  footerNote?: string;
}

export interface BotRow {
  slug: string;
  name: string;
  manifest: string;
  state: string;
  preview_deploy: string | null;
  production_deploy: string | null;
  project_id?: string;
  manifest_rev?: number;
  manifest_updated_at?: number | null;
  /** B5 applied content snapshots. `manifest` is the saved working copy only. */
  preview_manifest?: string | null;
  production_manifest?: string | null;
}

/** Parse a D1 manifest/snapshot string; never trust a malformed row. */
export function manifestFromText(text: string | null | undefined): BotManifest | null {
  if (typeof text !== "string") return null;
  try {
    const parsed = JSON.parse(text) as unknown;
    return validateManifest(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * B5 §15.4: content comes from the channel's applied snapshot, but the model
 * connection is always the current saved manifest's model (shared by preview
 * and live; a model edit applies immediately without rebuilding).
 */
export function effectiveChannelManifest(snapshot: BotManifest, saved: BotManifest): BotManifest | null {
  if (snapshot.slug !== saved.slug) return null;
  const effective: BotManifest = { ...snapshot, model: saved.model };
  return validateManifest(effective) ? effective : null;
}

/** Saved manifest content used for the "unbuilt changes" comparison (model excluded). */
export function contentManifestOf(manifest: BotManifest): Record<string, unknown> {
  const { model: _model, ...content } = manifest;
  return content;
}

export async function sha256Hex(value: string): Promise<string> {
  const bytes = new TextEncoder().encode(value);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Hash used by hasUnbuiltChanges: content only, never the model connection. */
export async function contentSha256(manifest: BotManifest): Promise<string> {
  return sha256Hex(JSON.stringify(contentManifestOf(manifest)));
}

export function publicConfig(manifest: BotManifest): PublicBotConfig {
  return {
    slug: manifest.slug,
    name: manifest.name,
    role: manifest.role,
    greeting: manifest.persona.greeting,
    descriptor: manifest.persona.descriptor,
    starters: manifest.starters,
    features: manifest.features,
    ...(manifest.persona.footerNote ? { footerNote: manifest.persona.footerNote } : {}),
  };
}

/** First inline-token-looking manifest key, or null. `*Ref` names are allowed. */
export function firstSecretField(value: unknown, path = ""): string | null {
  if (!value || typeof value !== "object") return null;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      const found = firstSecretField(value[i], `${path}[${i}]`);
      if (found) return found;
    }
    return null;
  }
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    const here = path ? `${path}.${key}` : key;
    if (/(?:api[-_]?token|access[-_]?token|secret|password|authorization|credential)$/i.test(key) && !/ref$/i.test(key)) {
      return here;
    }
    const found = firstSecretField(child, here);
    if (found) return found;
  }
  return null;
}

/**
 * Light validation for the fields the Worker must trust. B4 adds the model
 * provider contract and the bounded workflow limits. Build/seed use the same
 * rules (assertManifest calls validateWorkflow) so no path disagrees.
 */
export function validateManifest(value: unknown): value is BotManifest {
  if (!value || typeof value !== "object") return false;
  const m = value as Partial<BotManifest>;
  if (
    !(
      typeof m.slug === "string" &&
      cleanSlug(m.slug) === m.slug &&
      typeof m.name === "string" &&
      m.name.length > 0 &&
      typeof m.role === "string" &&
      !!m.icon &&
      typeof m.icon.seed === "string" &&
      m.icon.seed.length > 0 &&
      !!m.persona &&
      typeof m.persona.systemPrompt === "string" &&
      typeof m.persona.greeting === "string" &&
      typeof m.persona.descriptor === "string" &&
      Array.isArray(m.starters) &&
      m.starters.every((s) => typeof s === "string") &&
      !!m.features &&
      typeof m.features.attachments === "boolean" &&
      !!m.model
    )
  ) {
    return false;
  }
  if (firstSecretField(m) !== null) return false;
  const model = m.model as unknown as Record<string, unknown>;
  if (typeof model.model !== "string" || !model.model) return false;
  if (model.provider === "cloudflare-workers-ai") {
    if (model.mode !== "demo" || !/^@cf\/[A-Za-z0-9._/-]+$/.test(model.model)) return false;
  } else if (model.provider === "cloudflare-ai-gateway") {
    if (
      !isAccountId(model.accountId) ||
      !isGatewayId(model.gateway) ||
      !isApiTokenRef(model.apiTokenRef) ||
      !isGatewayModelId(model.model)
    ) {
      return false;
    }
  } else {
    return false;
  }
  return validateWorkflow((m as BotManifest).workflow) === null;
}
