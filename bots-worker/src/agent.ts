/**
 * BotAgent — a Think Durable Object holding one conversation.
 *
 * One object per (bot, channel, signed visitor, conversation). The Worker
 * hands it the bot manifest on the way in (`setManifest`) and names the
 * object from the visitor cookie; the client never names an object.
 *
 * Model: the B2 demo uses PTech's Workers AI binding (manifest.model.provider
 * "cloudflare-workers-ai"). The gateway branch is the B1-verified
 * createAI({ accountId, apiToken, gateway }) path, kept for B4's per-bot
 * gateway secret.
 */
import { Think } from "@cloudflare/think";
import { createAI } from "agents/models/ai-sdk";
import type { CloudflareLanguageModelId } from "agents/models/ai-sdk";
import type { Env } from "./env";
import type { BotManifest } from "./manifest";

export class BotAgent extends Think<Env> {
  private cachedManifest: BotManifest | null = null;

  /** Called by the Worker before it forwards a chat request to this object. */
  async setManifest(manifest: BotManifest): Promise<{ ok: true }> {
    this.cachedManifest = manifest;
    this.ctx.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS bot_manifest (id INTEGER PRIMARY KEY CHECK (id = 1), json TEXT NOT NULL)",
    );
    this.ctx.storage.sql.exec(
      "INSERT INTO bot_manifest (id, json) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET json = excluded.json",
      JSON.stringify(manifest),
    );
    return { ok: true };
  }

  /** Synchronous read for Think hooks (getModel/getSystemPrompt cannot await). */
  manifest(): BotManifest {
    if (this.cachedManifest) return this.cachedManifest;
    const row = this.ctx.storage.sql.exec("SELECT json FROM bot_manifest WHERE id = 1").toArray()[0] as
      | { json: string }
      | undefined;
    if (!row) throw new Error("BotAgent has no manifest yet");
    this.cachedManifest = JSON.parse(row.json) as BotManifest;
    return this.cachedManifest;
  }

  getModel() {
    const manifest = this.manifest();
    if (manifest.model.provider === "cloudflare-ai-gateway") {
      // B4: per-bot gateway secret; B2 never selects this branch for Poppy.
      if (!this.env.BYO_API_TOKEN || !manifest.model.accountId || !manifest.model.gateway) {
        throw new Error("This bot's gateway credential is not configured.");
      }
      const ai = createAI({
        accountId: manifest.model.accountId,
        apiToken: this.env.BYO_API_TOKEN,
        gateway: manifest.model.gateway,
      });
      return ai(manifest.model.model as CloudflareLanguageModelId);
    }
    // Demo path (B2): PTech's own Workers AI binding. Swap to the gateway
    // branch in B4 once a per-bot gateway token exists.
    const ai = createAI({ binding: this.env.AI });
    return ai(manifest.model.model as CloudflareLanguageModelId);
  }

  getSystemPrompt(): string {
    return this.manifest().persona.systemPrompt;
  }

  /** Delete this conversation's object storage (called after the directory drops it). */
  async wipe(): Promise<{ ok: true }> {
    await this.ctx.storage.deleteAll();
    this.cachedManifest = null;
    return { ok: true };
  }
}
