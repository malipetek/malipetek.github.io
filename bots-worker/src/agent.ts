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
import type { ChatResponseResult } from "@cloudflare/think";
import { createAI } from "agents/models/ai-sdk";
import type { CloudflareLanguageModelId } from "agents/models/ai-sdk";
import type { UIMessage } from "ai";
import type { Env } from "./env";
import type { BotManifest } from "./manifest";
import { deliverPush, replyPushLedgerKey, replyPushPayload, shouldSendReplyPush } from "./push";
import { chatFrameLimit, LIMITS, LIMIT_MESSAGES, dailyTurnsLimit, demoDisabled } from "./limits";

/** A Think WebSocket connection's state (hibernation-safe attachment). */
type PresenceState = { ptech?: { visible?: boolean; at?: number } } & Record<string, unknown>;

export class BotAgent extends Think<Env> {
  private cachedManifest: BotManifest | null = null;

  /** Called by the Worker before it forwards a chat request to this object. */
  async setManifest(manifest: BotManifest, context?: { directoryName?: string; conversationId?: string }): Promise<{ ok: true }> {
    this.cachedManifest = manifest;
    this.ctx.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS bot_manifest (id INTEGER PRIMARY KEY CHECK (id = 1), json TEXT NOT NULL)",
    );
    this.ctx.storage.sql.exec(
      "INSERT INTO bot_manifest (id, json) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET json = excluded.json",
      JSON.stringify(manifest),
    );
    if (context?.directoryName && context.conversationId) {
      this.ctx.storage.sql.exec(
        "CREATE TABLE IF NOT EXISTS bot_context (id INTEGER PRIMARY KEY CHECK (id = 1), dir_name TEXT NOT NULL, conversation_id TEXT NOT NULL)",
      );
      this.ctx.storage.sql.exec(
        "INSERT INTO bot_context (id, dir_name, conversation_id) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET dir_name = excluded.dir_name, conversation_id = excluded.conversation_id",
        context.directoryName,
        context.conversationId,
      );
    }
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

  // ——— B3 presence + reply push ————————————————————————————————————————

  private conversationId(): string {
    try {
      const row = this.ctx.storage.sql
        .exec("SELECT conversation_id FROM bot_context WHERE id = 1")
        .toArray()[0] as { conversation_id: string } | undefined;
      if (row) return row.conversation_id;
    } catch {
      /* no context table yet */
    }
    return this.name.slice(this.name.lastIndexOf(":") + 1);
  }

  private directoryName(): string | null {
    try {
      const row = this.ctx.storage.sql
        .exec("SELECT dir_name FROM bot_context WHERE id = 1")
        .toArray()[0] as { dir_name: string } | undefined;
      if (row) return row.dir_name;
    } catch {
      /* no context table yet */
    }
    const suffix = `:c:${this.conversationId()}`;
    return this.name.endsWith(suffix) ? `${this.name.slice(0, -suffix.length)}:dir` : null;
  }

  private setConnectionVisible(connection: { state: unknown; setState: (state: unknown) => unknown }, visible: boolean): void {
    const previous = (connection.state ?? {}) as PresenceState;
    connection.setState({ ...previous, ptech: { visible, at: Date.now() } });
  }

  private hasVisibleConnection(): boolean {
    // Connection.state lives on the Agents SDK's Connection wrapper (its
    // WebSocket attachment); the SDK marks the accessor @internal but it is
    // the documented state API (`Connection.state` / `setState`). A visible
    // state older than 90s (heartbeat is 20s) no longer suppresses a push:
    // a sleeping laptop / crashed tab cannot hold the gate forever.
    const sockets = (this as unknown as { _webSockets: { getConnections(): Iterable<{ state?: PresenceState | null }> } })._webSockets.getConnections();
    const staleBefore = Date.now() - 90_000;
    for (const connection of sockets) {
      const presence = connection.state?.ptech;
      if (presence?.visible === true && (presence.at ?? 0) > staleBefore) return true;
    }
    return false;
  }

  // Think installs a wrapper around these; our override is still called by it.
  async onConnect(connection: Parameters<Think<Env>["onConnect"]>[0], ctx: Parameters<Think<Env>["onConnect"]>[1]): Promise<void> {
    await super.onConnect(connection, ctx);
    // A fresh tab is foreground until it tells us otherwise (it does so right after open).
    this.setConnectionVisible(connection, true);
  }

  private sendLimitNotice(connection: unknown, message: string): void {
    try {
      (connection as { send?: (data: string) => unknown }).send?.(
        JSON.stringify({ type: "ptech:rate-limited", message }),
      );
    } catch {
      /* the socket may already be gone */
    }
  }

  async onMessage(
    connection: Parameters<Think<Env>["onMessage"]>[0],
    message: Parameters<Think<Env>["onMessage"]>[1],
  ): Promise<void> {
    if (typeof message === "string") {
      let parsed: { type?: unknown; state?: unknown } & Record<string, unknown> = {};
      try {
        parsed = JSON.parse(message) as typeof parsed;
      } catch {
        /* not our frame; let Think handle/deal with it */
      }
      if (parsed?.type === "ptech:presence") {
        this.setConnectionVisible(connection, parsed.state === "visible");
        return;
      }
      // B2R: a turn is only allowed through if it fits the message/context
      // caps, the per-visitor burst gate and the global daily demo budget.
      // The HTTP /quota preflight runs first for the UI; this is the gate an
      // attacker talking straight to the WebSocket cannot skip.
      if (parsed?.type === "cf_agent_use_chat_request") {
        if (demoDisabled(this.env)) {
          this.sendLimitNotice(connection, LIMIT_MESSAGES.demoDisabled);
          return;
        }
        const limitMessage = chatFrameLimit(parsed);
        if (limitMessage) {
          this.sendLimitNotice(connection, limitMessage);
          return;
        }
        const dirName = this.directoryName();
        if (dirName) {
          const burst = await this.env.BotDirectory.getByName(dirName).takeRate(
            "turn-ws-burst",
            LIMITS.turnBurst.limit,
            LIMITS.turnBurst.windowMs,
          );
          if (!burst.allowed) {
            this.sendLimitNotice(connection, LIMIT_MESSAGES.turnRate);
            return;
          }
        }
        const day = new Date().toISOString().slice(0, 10);
        const budget = await this.env.BotDirectory.getByName("v1:global:usage").takeRate(
          `turn:${day}`,
          dailyTurnsLimit(this.env),
          24 * 60 * 60 * 1000,
        );
        if (!budget.allowed) {
          this.sendLimitNotice(connection, LIMIT_MESSAGES.dailyBudget);
          return;
        }
      }
    }
    await super.onMessage(connection, message);
  }

  async onClose(
    connection: Parameters<Think<Env>["onClose"]>[0],
    code: Parameters<Think<Env>["onClose"]>[1],
    reason: Parameters<Think<Env>["onClose"]>[2],
    wasClean: Parameters<Think<Env>["onClose"]>[3],
  ): Promise<void> {
    try {
      this.setConnectionVisible(connection, false);
    } catch {
      /* the connection is going away anyway */
    }
    await super.onClose(connection, code, reason, wasClean);
  }

  /** The text parts of the finalized assistant message (never reasoning/tool args). */
  private replyText(message: UIMessage): string {
    return (message.parts ?? [])
      .filter((part) => part.type === "text")
      .map((part) => (part as { text?: string }).text ?? "")
      .join("");
  }

  /** A turn that is waiting for a tool approval is not a finished reply. */
  private hasPendingApproval(message: UIMessage): boolean {
    return (message.parts ?? []).some((part) => {
      const p = part as { type?: string; state?: string };
      return (p.type === "dynamic-tool" || (p.type ?? "").startsWith("tool-")) && (p.state ?? "").includes("approval");
    });
  }

  /**
   * §3.4 — called after every turn. Only a normally-completed, non-empty reply
   * with no visible socket for this conversation produces exactly one push per
   * subscription. The requestId ledger makes that once-only even if the hook
   * is delivered again after a recovery.
   */
  async onChatResponse(result: ChatResponseResult): Promise<void> {
    try {
      const text = result.message ? this.replyText(result.message) : "";
      const pendingApproval = result.message ? this.hasPendingApproval(result.message) : false;
      if (
        !shouldSendReplyPush({
          status: result.status,
          text,
          hasVisibleConnection: this.hasVisibleConnection(),
          alreadySent: false,
          hasPendingApproval: pendingApproval,
        })
      ) {
        return;
      }

      const directory = this.directoryName();
      if (!directory) return;
      const dir = this.env.BotDirectory.getByName(directory);
      const subscriptions = await dir.listPushSubscriptions();
      if (subscriptions.length === 0) return;

      // The ledger identity is the assistant message id, not the request id:
      // a Think continuation turn has a new requestId but the same message.
      this.ctx.storage.sql.exec(
        "CREATE TABLE IF NOT EXISTS push_ledger (request_id TEXT PRIMARY KEY, created_at INTEGER NOT NULL)",
      );
      const ledgerKey = replyPushLedgerKey(result);
      const claimed = this.ctx.storage.sql.exec(
        "INSERT OR IGNORE INTO push_ledger (request_id, created_at) VALUES (?, ?)",
        ledgerKey,
        Date.now(),
      );
      if (claimed.rowsWritten === 0) return;

      let sent = 0;
      try {
        const payload = replyPushPayload(this.manifest().name, text, this.conversationId());
        const outcome = await deliverPush(this.env, subscriptions, payload);
        sent = outcome.sent;
        for (const endpoint of outcome.gone) await dir.removePushSubscription(endpoint);
      } catch (error) {
        // Release the claim on any failure after the claim: a recovered hook
        // (or a retry) may then deliver the notification instead of losing it.
        this.ctx.storage.sql.exec("DELETE FROM push_ledger WHERE request_id = ?", ledgerKey);
        throw error;
      }
      if (sent === 0) this.ctx.storage.sql.exec("DELETE FROM push_ledger WHERE request_id = ?", ledgerKey);
    } catch (error) {
      // A push failure must never break the chat reply itself.
      console.error("B3 reply push failed:", error);
    }
  }
}
