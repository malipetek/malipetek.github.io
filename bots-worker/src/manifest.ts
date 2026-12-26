import { cleanSlug } from "../../shared/slugs.ts";

/**
 * The per-bot manifest (plan manifest v0 + the B0 fields the template needs).
 * The D1 `bots.manifest` column holds this JSON verbatim. Secrets never live
 * here — `model.apiTokenRef` names a secret only (B4).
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
  model: {
    /** B2 ships the demo Workers AI binding path; the gateway path is B4. */
    provider: "cloudflare-workers-ai" | "cloudflare-ai-gateway";
    model: string;
    accountId?: string;
    gateway?: string;
    apiTokenRef?: string;
  };
  access: "link";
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

/** Light validation for the fields the Worker must trust. */
export function validateManifest(value: unknown): value is BotManifest {
  if (!value || typeof value !== "object") return false;
  const m = value as Partial<BotManifest>;
  return (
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
    !!m.model &&
    typeof m.model.model === "string"
  );
}
