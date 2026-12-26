/**
 * BotAgent — the B1 spike's Think Durable Object.
 *
 * One object per (bot, channel, signed visitor). Think owns the transcript,
 * streaming, sessions and the cf_agent_chat_* protocol. This subclass adds:
 *   - getModel(): createAI({ accountId, apiToken, gateway })(model) — BYO AI Gateway
 *     (or a deterministic mock model for local tests: SPIKE_MODEL=mock)
 *   - push subscriptions in the object's own SQLite
 *   - a Web Push on every completed reply + a test push for the e2e test
 */
import { Think } from "@cloudflare/think";
import type { ChatResponseResult } from "@cloudflare/think";
import { createAI } from "agents/models/ai-sdk";
import type { CloudflareLanguageModelId } from "agents/models/ai-sdk";
import { MockLanguageModelV4 } from "ai/test";
import { sendNotification, WebPushError } from "web-push";
import type { Env } from "./env";

export interface PushSubscriptionRecord {
  endpoint: string;
  expirationTime?: number | null;
  keys: { p256dh: string; auth: string };
}

export interface PushPayload {
  title: string;
  body: string;
  tag?: string;
  url?: string;
}

/** Deterministic streaming model for local tests: no network, no account. */
export function mockModel(): MockLanguageModelV4 {
  return new MockLanguageModelV4({
    provider: "spike-mock",
    modelId: "spike-mock",
    doStream: async () => ({
      stream: new ReadableStream({
        start(controller) {
          controller.enqueue({ type: "stream-start", warnings: [] });
          controller.enqueue({ type: "text-start", id: "spike-text" });
          for (const delta of ["Hello", " from", " the", " Think", " spike", "."]) {
            controller.enqueue({ type: "text-delta", id: "spike-text", delta });
          }
          controller.enqueue({ type: "text-end", id: "spike-text" });
          controller.enqueue({
            type: "finish",
            finishReason: { unified: "stop", raw: "stop" },
            usage: {
              inputTokens: { total: 12, noCache: 12, cacheRead: 0, cacheWrite: 0 },
              outputTokens: { total: 6, text: 6, reasoning: 0 },
            },
          });
          controller.close();
        },
      }),
    }),
  });
}

function replyText(message: ChatResponseResult["message"]): string {
  const parts = (message as { parts?: Array<{ type?: string; text?: string }> }).parts ?? [];
  return parts
    .filter((part) => part.type === "text" && typeof part.text === "string")
    .map((part) => part.text)
    .join("")
    .trim();
}

export class BotAgent extends Think<Env> {
  getModel() {
    if (this.env.SPIKE_MODEL === "mock") return mockModel();
    const ai = createAI({
      accountId: this.env.BYO_ACCOUNT_ID!,
      apiToken: this.env.BYO_API_TOKEN!,
      gateway: this.env.BYO_GATEWAY!,
    });
    return ai(this.env.BYO_MODEL! as CloudflareLanguageModelId);
  }

  getSystemPrompt(): string {
    return "You are a helpful bot on ptechsolutions.dev. Keep replies short.";
  }

  private pushReady(): boolean {
    this.ctx.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS bot_push_subscriptions (endpoint TEXT PRIMARY KEY, p256dh TEXT NOT NULL, auth TEXT NOT NULL, created_at INTEGER NOT NULL)",
    );
    return true;
  }

  /** Called by the Worker over RPC after the signed visitor cookie was checked. */
  async addPushSubscription(subscription: PushSubscriptionRecord): Promise<{ ok: true }> {
    this.pushReady();
    this.ctx.storage.sql
      .exec(
        "INSERT INTO bot_push_subscriptions (endpoint, p256dh, auth, created_at) VALUES (?, ?, ?, ?) ON CONFLICT(endpoint) DO UPDATE SET p256dh = excluded.p256dh, auth = excluded.auth",
        subscription.endpoint,
        subscription.keys.p256dh,
        subscription.keys.auth,
        Date.now(),
      )
      .toArray();
    return { ok: true };
  }

  async removePushSubscription(endpoint: string): Promise<{ ok: true; removed: number }> {
    this.pushReady();
    const before = this.countPushSubscriptions();
    this.ctx.storage.sql.exec("DELETE FROM bot_push_subscriptions WHERE endpoint = ?", endpoint).toArray();
    return { ok: true, removed: before - this.countPushSubscriptions() };
  }

  countPushSubscriptions(): number {
    this.pushReady();
    const row = this.ctx.storage.sql.exec("SELECT count(*) AS n FROM bot_push_subscriptions").one() as { n: number };
    return Number(row.n);
  }

  listPushSubscriptions(): PushSubscriptionRecord[] {
    this.pushReady();
    const rows = this.ctx.storage.sql
      .exec("SELECT endpoint, p256dh, auth FROM bot_push_subscriptions")
      .toArray() as Array<{ endpoint: string; p256dh: string; auth: string }>;
    return rows.map((row) => ({ endpoint: row.endpoint, keys: { p256dh: row.p256dh, auth: row.auth } }));
  }

  /** Send one Web Push to every subscription; prune endpoints the push service says are gone. */
  async sendPush(payload: PushPayload): Promise<{ sent: number; failed: number; removed: number }> {
    const subscriptions = this.listPushSubscriptions();
    let sent = 0;
    let failed = 0;
    let removed = 0;
    for (const subscription of subscriptions) {
      try {
        await sendNotification(subscription, JSON.stringify(payload), {
          TTL: 300,
          urgency: "normal",
          vapidDetails: {
            subject: this.env.VAPID_SUBJECT,
            publicKey: this.env.VAPID_PUBLIC_KEY,
            privateKey: this.env.VAPID_PRIVATE_KEY,
          },
        });
        sent++;
      } catch (error) {
        failed++;
        const status = error instanceof WebPushError ? error.statusCode : 0;
        if (status === 404 || status === 410) {
          this.ctx.storage.sql.exec("DELETE FROM bot_push_subscriptions WHERE endpoint = ?", subscription.endpoint).toArray();
          removed++;
        } else {
          console.warn("web push failed", status, error instanceof Error ? error.message : String(error));
        }
      }
    }
    return { sent, failed, removed };
  }

  /** HTTP test hook (reachable only through the visitor-checked Worker path). */
  async sendTestPush(): Promise<{ sent: number; failed: number; removed: number }> {
    return this.sendPush({
      title: "PTech Bot",
      body: "Test notification from your bot.",
      tag: "spike-test",
      url: "/?from=push",
    });
  }

  /**
   * Think calls this after every turn that produced an assistant message —
   * including programmatic/scheduled turns. B1 sends unconditionally to prove
   * the path; B3 adds the foreground/visibility check and the notification copy.
   */
  async onChatResponse(result: ChatResponseResult): Promise<void> {
    if (result.status !== "completed") return;
    const text = replyText(result.message);
    await this.sendPush({
      title: "PTech Bot",
      body: text.slice(0, 120) || "New reply",
      tag: `reply-${result.requestId}`,
      url: "/?from=push",
    });
  }
}
