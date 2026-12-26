/**
 * BotAgent — a Think Durable Object holding one conversation.
 *
 * One object per (bot, channel, signed visitor, conversation). The Worker
 * hands it the bot manifest on the way in (`setManifest`) and names the
 * object from the visitor cookie; the client never names an object.
 *
 * Model: the B2 demo uses PTech's Workers AI binding (manifest.model.provider
 * "cloudflare-workers-ai", mode "demo"). A B4 bot can instead use its own
 * Cloudflare AI Gateway via createAI({ accountId, apiToken, gateway }); its
 * token is decrypted from the per-bot encrypted credential at call time and is
 * never written back to storage as plaintext.
 */
import { Think } from "@cloudflare/think";
import type { ChatResponseResult } from "@cloudflare/think";
import { createAI } from "agents/models/ai-sdk";
import type { CloudflareLanguageModelId } from "agents/models/ai-sdk";
import type { UIMessage } from "ai";
import type { Env } from "./env";
import type { BotManifest } from "./manifest";
import { deliverPush, isTerminalAssistantMessage, replyPushLedgerKey, replyPushPayload, shouldSendReplyPush } from "./push";
import { chatFrameLimit, LIMITS, LIMIT_MESSAGES, TURN_BUCKETS, dailyTurnsLimit, demoDisabled } from "./limits";
import {
  GatewayCredentialError,
  GATEWAY_ERRORS,
  decryptGatewayToken,
  gatewayRecordMatchesManifest,
  type GatewayCredentialRecord,
} from "./gateway";
import { workflowOf, workflowTools } from "./workflow";

/** A Think WebSocket connection's state (hibernation-safe attachment). */
type PresenceState = { ptech?: { visible?: boolean; at?: number } } & Record<string, unknown>;

export interface AgentManifestContext {
  directoryName?: string;
  conversationId?: string;
  /**
   * The sealed B4 credential record (ciphertext + IV; never the plaintext
   * token). Pass null/omit to clear a previous record for this conversation.
   */
  gateway?: GatewayCredentialRecord | null;
  /**
   * SHA-256-derived client IP key from the Worker (never the raw address or
   * the visitor cookie). BotAgent.onMessage charges the same per-IP buckets
   * as the quota preflight; persisted hashed in DO SQLite for hibernation.
   */
  ipDigest?: string;
}

export class BotAgent extends Think<Env> {
  private cachedManifest: BotManifest | null = null;
  private cachedGateway: GatewayCredentialRecord | null = null;
  private cachedIpDigest: string | null = null;

  // B4: public bots may use only the manifest-allowlisted workflow tools.
  // Think's built-in workspace / MCP / fetch tools must not be callable; the
  // beforeTurn activeTools allowlist below is the enforcement point.
  includeMcpTools = false;
  fetchTools = false as const;

  /** Called by the Worker before it forwards a chat request to this object. */
  async setManifest(manifest: BotManifest, context?: AgentManifestContext): Promise<{ ok: true }> {
    this.cachedManifest = manifest;
    this.ctx.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS bot_manifest (id INTEGER PRIMARY KEY CHECK (id = 1), json TEXT NOT NULL)",
    );
    this.ctx.storage.sql.exec(
      "INSERT INTO bot_manifest (id, json) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET json = excluded.json",
      JSON.stringify(manifest),
    );
    this.ctx.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS bot_gateway (id INTEGER PRIMARY KEY CHECK (id = 1), json TEXT NOT NULL)",
    );
    this.cachedGateway = context?.gateway ?? null;
    if (context?.gateway) {
      this.ctx.storage.sql.exec(
        "INSERT INTO bot_gateway (id, json) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET json = excluded.json",
        JSON.stringify(context.gateway),
      );
    } else {
      this.ctx.storage.sql.exec("DELETE FROM bot_gateway WHERE id = 1");
    }
    this.ctx.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS bot_quota_identity (id INTEGER PRIMARY KEY CHECK (id = 1), ip_digest TEXT NOT NULL)",
    );
    this.cachedIpDigest = context?.ipDigest ?? null;
    if (context?.ipDigest) {
      this.ctx.storage.sql.exec(
        "INSERT INTO bot_quota_identity (id, ip_digest) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET ip_digest = excluded.ip_digest",
        context.ipDigest,
      );
    } else {
      this.ctx.storage.sql.exec("DELETE FROM bot_quota_identity WHERE id = 1");
    }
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

  /** Hashed IP key for the shared per-IP quota bucket (never the raw address). */
  private clientIpDigest(): string {
    if (this.cachedIpDigest) return this.cachedIpDigest;
    try {
      const row = this.ctx.storage.sql.exec("SELECT ip_digest FROM bot_quota_identity WHERE id = 1").toArray()[0] as
        | { ip_digest: string }
        | undefined;
      if (row?.ip_digest) {
        this.cachedIpDigest = row.ip_digest;
        return row.ip_digest;
      }
    } catch {
      /* older DO or a direct test without setManifest */
    }
    // Fail closed into one shared bucket rather than silently skipping IP limits.
    return "0".repeat(32);
  }

  /** Encrypted B4 credential envelope (survives DO hibernation; no plaintext at rest). */
  private gatewayRecord(): GatewayCredentialRecord | null {
    if (this.cachedGateway) return this.cachedGateway;
    try {
      const row = this.ctx.storage.sql.exec("SELECT json FROM bot_gateway WHERE id = 1").toArray()[0] as
        | { json: string }
        | undefined;
      if (row) this.cachedGateway = JSON.parse(row.json) as GatewayCredentialRecord;
    } catch {
      /* no gateway row yet */
    }
    return this.cachedGateway;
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

  getModel(): any {
    const manifest = this.manifest();
    if (manifest.model.provider === "cloudflare-ai-gateway") {
      // Think awaits getModel() in every actual call site (0.26.1); an async
      // result is required because WebCrypto decryption is async.
      return this.gatewayModel(manifest);
    }
    // Demo path (B2): PTech's own Workers AI binding, rate-limited in
    // runLimits/onMessage. Never a fallback for a BYO/customer bot.
    const ai = createAI({ binding: this.env.AI });
    return ai(manifest.model.model as CloudflareLanguageModelId);
  }

  private async gatewayModel(manifest: BotManifest): Promise<unknown> {
    const binding = manifest.model;
    if (binding.provider !== "cloudflare-ai-gateway") throw new Error("Not a gateway bot.");
    const record = this.gatewayRecord();
    if (!record) throw new GatewayCredentialError("gateway_not_configured", GATEWAY_ERRORS.notConfigured);
    if (record.slug !== manifest.slug || !gatewayRecordMatchesManifest(record, binding)) {
      throw new GatewayCredentialError("gateway_mismatch", GATEWAY_ERRORS.mismatch);
    }
    // Server-side, per call. The plaintext token is a local variable only; it
    // is never stored in D1, DO storage, a client payload, manifest or log.
    const apiToken = await decryptGatewayToken(this.env.BOT_SECRET_KEY, manifest.slug, record.ciphertext, record.iv);
    const ai = createAI({ accountId: record.accountId, apiToken, gateway: record.gateway });
    return ai(binding.model as CloudflareLanguageModelId);
  }

  getSystemPrompt(): string {
    const manifest = this.manifest();
    const workflow = workflowOf(manifest);
    if (workflow.tools.includes("knowledge_search") && workflow.knowledge.length > 0) {
      // Only a usage hint is appended. The actual knowledge entries never
      // enter the system prompt; they are reachable solely through the tool.
      return `${manifest.persona.systemPrompt}\n\nYou have a knowledge_search tool for this bot's own curated knowledge. Use it for questions it may cover. If it returns no matches, say plainly that you don't know instead of guessing.`;
    }
    return manifest.persona.systemPrompt;
  }

  /** B4: only manifest-allowlisted workflow tools; Think's extra built-ins are filtered in beforeTurn. */
  getTools() {
    return workflowTools(workflowOf(this.manifest()));
  }

  beforeTurn() {
    return { activeTools: workflowOf(this.manifest()).tools };
  }

  /** Delete this conversation's object storage (called after the directory drops it). */
  async wipe(): Promise<{ ok: true }> {
    await this.ctx.storage.deleteAll();
    this.cachedManifest = null;
    this.cachedGateway = null;
    this.cachedIpDigest = null;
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

  /**
   * Tell the client why a frame was rejected AND settle the turn it belongs
   * to. The custom frame drives the calm banner; the
   * `cf_agent_use_chat_response` error frame is the protocol terminal that
   * `useAgentChat` needs so its submitted/busy state cannot stick. (F1/R2)
   */
  private sendLimitNotice(connection: unknown, message: string, requestId?: string): void {
    try {
      const send = (connection as { send?: (data: string) => unknown }).send?.bind(connection);
      send?.(JSON.stringify({ type: "ptech:rate-limited", message, ...(requestId ? { requestId } : {}) }));
      if (requestId) {
        send?.(
          JSON.stringify({
            type: "cf_agent_use_chat_response",
            id: requestId,
            error: true,
            done: true,
            body: message,
          }),
        );
      }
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
      // F1/R1: the HTTP /quota preflight only peeks the B2R turn buckets; the
      // real WebSocket turn consumes the same per-visitor minute/day and
      // per-IP minute buckets here (the earlier gap let a direct socket skip
      // three of the five quota checks). A normal UI send is charged once.
      if (parsed?.type === "cf_agent_use_chat_request") {
        const requestId = typeof parsed.id === "string" && parsed.id ? parsed.id : undefined;
        const isDemo = this.manifest().model.provider === "cloudflare-workers-ai";
        if (isDemo && demoDisabled(this.env)) {
          this.sendLimitNotice(connection, LIMIT_MESSAGES.demoDisabled, requestId);
          return;
        }
        const limitMessage = chatFrameLimit(parsed);
        if (limitMessage) {
          this.sendLimitNotice(connection, limitMessage, requestId);
          return;
        }
        const dirName = this.directoryName();
        if (!dirName) {
          this.sendLimitNotice(connection, LIMIT_MESSAGES.turnRate, requestId);
          return;
        }
        const dir = this.env.BotDirectory.getByName(dirName);
        const minute = await dir.takeRate(TURN_BUCKETS.visitorMinute, LIMITS.turnPreflight.limit, LIMITS.turnPreflight.windowMs);
        if (!minute.allowed) {
          this.sendLimitNotice(connection, LIMIT_MESSAGES.turnRate, requestId);
          return;
        }
        const ip = this.env.BotDirectory.getByName(`v1:ratelimit:${this.clientIpDigest()}`);
        const ipMinute = await ip.takeRate(TURN_BUCKETS.ipMinute, LIMITS.turnPerIp.limit, LIMITS.turnPerIp.windowMs);
        if (!ipMinute.allowed) {
          this.sendLimitNotice(connection, LIMIT_MESSAGES.turnRate, requestId);
          return;
        }
        const visitorDay = await dir.takeRate(TURN_BUCKETS.visitorDay, LIMITS.turnVisitorDay.limit, LIMITS.turnVisitorDay.windowMs);
        if (!visitorDay.allowed) {
          this.sendLimitNotice(connection, LIMIT_MESSAGES.turnRate, requestId);
          return;
        }
        const burst = await dir.takeRate(TURN_BUCKETS.wsBurst, LIMITS.turnBurst.limit, LIMITS.turnBurst.windowMs);
        if (!burst.allowed) {
          this.sendLimitNotice(connection, LIMIT_MESSAGES.turnRate, requestId);
          return;
        }
        if (isDemo) {
          // The global daily demo budget protects PTech-paid inference only;
          // a BYO gateway bot still has its per-visitor / burst limits.
          const day = new Date().toISOString().slice(0, 10);
          const budget = await this.env.BotDirectory.getByName("v1:global:usage").takeRate(
            `turn:${day}`,
            dailyTurnsLimit(this.env),
            24 * 60 * 60 * 1000,
          );
          if (!budget.allowed) {
            this.sendLimitNotice(connection, LIMIT_MESSAGES.dailyBudget, requestId);
            return;
          }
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
          terminal: result.message ? isTerminalAssistantMessage(result.message) : false,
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
