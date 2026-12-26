/**
 * B3 — reply Web Push: preview text, payload shapes, delivery + pruning.
 *
 * Pure enough to unit test: the text/payload builders never touch the
 * network, and deliverPush takes the sender as an argument (default:
 * web-push's sendNotification).
 */
import { sendNotification } from "web-push";
import type { Env } from "./env";
import type { PushSubscriptionRecord } from "./directory";

export const PUSH_ICON = "/icons/icon-192.png";
export const PUSH_BADGE = "/icons/badge-96.png";
export const PUSH_TTL_SECONDS = 24 * 60 * 60;
/** §3.4: first 140 characters of the plain-text preview. */
export const PREVIEW_LIMIT = 140;

export interface ReplyPushPayload {
  title: string;
  body: string;
  icon: string;
  badge: string;
  conversationId: string;
  url: string;
}

export interface TestPushPayload {
  title: string;
  body: string;
  icon: string;
  badge: string;
  tag: string;
  url: string;
}

const ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  "#39": "'",
};

/**
 * Turn a finished assistant reply (markdown) into the short plain-text body
 * used in a push payload. Not a renderer: strip the syntax, keep the words.
 */
export function previewText(markdown: string, botName: string): string {
  let text = String(markdown ?? "").replace(/\r\n?/g, "\n");

  // autolinks first — before the HTML tag stripper would eat <https://…>
  text = text.replace(/<((?:https?:\/\/|mailto:)[^\s<>]+)>/g, "$1");
  // raw HTML is stripped (tags only; their text content stays)
  text = text.replace(/<[^>]*>/g, " ");
  text = text.replace(/&(amp|lt|gt|quot|apos|nbsp|#39);/g, (_, e: string) => ENTITIES[e] ?? " ");

  // drop the GFM table separator + its rules, but keep the cell text
  text = text.replace(/^\s{0,3}\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)+\|?\s*$/gm, " ");
  // fenced-code fence lines (keep the code text itself)
  text = text.replace(/^\s{0,3}(?:```|~~~)[^\n]*$/gm, "");
  text = text.replace(/^[ \t]{0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/gm, "");

  text = text
    .split("\n")
    .map((line) =>
      line
        .replace(/^\s{0,3}#{1,6}\s+/, "")
        .replace(/^\s{0,3}>\s?/, "")
        .replace(/^\s{0,3}(?:[-+*]|\d+[.)])\s+(?:\[[ xX]\]\s+)?/, "")
        .replace(/\|/g, " "),
    )
    .join("\n");

  // images → alt text; links → label; reference links → label
  text = text.replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1");
  text = text.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1");
  text = text.replace(/\[([^\]]+)\]\[[^\]]*\]/g, "$1");
  // link reference definitions: [id]: https://…
  text = text.replace(/^\s*\[[^\]]+\]:\s*\S+.*$/gm, "");

  // inline code backticks, emphasis markers
  text = text.replace(/`+([^`]+?)`+/g, "$1");
  text = text.replace(/(\*\*|__)(?=\S)([\s\S]*?\S)\1/g, "$2");
  text = text.replace(/~~(?=\S)([\s\S]*?\S)~~/g, "$1");
  text = text.replace(/(^|[^\w*])\*(?=\S)([^*\n]+?)\*(?=\W|$)/g, "$1$2");
  text = text.replace(/(^|[^\w_])_(?=\S)([^_\n]+?)_(?=\W|$)/g, "$1$2");
  // backslash escapes
  text = text.replace(/\\([\\`*_{}\[\]()#+\-.!|>~])/g, "$1");

  text = text.replace(/\s+/g, " ").trim();
  if (!text) return `${botName} replied.`;

  const chars = Array.from(text);
  if (chars.length > PREVIEW_LIMIT) {
    return chars.slice(0, PREVIEW_LIMIT).join("").trimEnd() + "…";
  }
  return text;
}

/** Exactly the six fields of §3.4 — no tag, no requireInteraction, no actions. */
export function replyPushPayload(botName: string, replyMarkdown: string, conversationId: string): ReplyPushPayload {
  return {
    title: botName,
    body: previewText(replyMarkdown, botName),
    icon: PUSH_ICON,
    badge: PUSH_BADGE,
    conversationId,
    url: `/?c=${encodeURIComponent(conversationId)}`,
  };
}

/** The real test path: same icon/badge/click behaviour, no conversation turn. */
export function testPushPayload(botName: string, now: number = Date.now()): TestPushPayload {
  return {
    title: botName,
    body: `Test notification. Replies from ${botName} will show up like this.`,
    icon: PUSH_ICON,
    badge: PUSH_BADGE,
    tag: `test-${now}`,
    url: "/",
  };
}

export interface PushOutcome {
  sent: number;
  /** 404/410 endpoints the caller must delete from the subscription store. */
  gone: string[];
  failed: number;
}

export type PushSender = (
  subscription: { endpoint: string; keys: { p256dh: string; auth: string } },
  payload: string,
  options: {
    TTL: number;
    urgency: "normal";
    vapidDetails: { subject: string; publicKey: string; privateKey: string };
  },
) => Promise<unknown>;

/** The one VAPID/TTL/urgency shape every B3 push uses (no Topic). */
export function pushOptions(env: Env) {
  if (!env.VAPID_PUBLIC_KEY || !env.VAPID_PRIVATE_KEY || !env.VAPID_SUBJECT) {
    throw new Error("Web Push is not configured");
  }
  return {
    TTL: PUSH_TTL_SECONDS,
    urgency: "normal" as const,
    vapidDetails: {
      subject: env.VAPID_SUBJECT,
      publicKey: env.VAPID_PUBLIC_KEY,
      privateKey: env.VAPID_PRIVATE_KEY,
    },
  };
}

/** Send one payload to each subscribed device. 404/410 → gone (prune); anything else → failed. */
export async function deliverPush(
  env: Env,
  subscriptions: PushSubscriptionRecord[],
  payload: ReplyPushPayload | TestPushPayload,
  send: PushSender = sendNotification as unknown as PushSender,
): Promise<PushOutcome> {
  const options = pushOptions(env);
  const body = JSON.stringify(payload);
  const outcome: PushOutcome = { sent: 0, gone: [], failed: 0 };
  for (const subscription of subscriptions) {
    try {
      await send({ endpoint: subscription.endpoint, keys: subscription.keys }, body, options);
      outcome.sent++;
    } catch (error) {
      const e = error as { statusCode?: number; body?: string; headers?: Record<string, string>; message?: string } | null;
      let host = "invalid";
      try {
        host = new URL(subscription.endpoint).host;
      } catch {
        /* keep invalid */
      }
      console.warn("push send failed", JSON.stringify({ statusCode: e?.statusCode, body: (e?.body ?? "").slice(0, 200), host }));
      const status = e?.statusCode;
      if (status === 404 || status === 410) outcome.gone.push(subscription.endpoint);
      else outcome.failed++;
    }
  }
  return outcome;
}

const SETTLED_TOOL_STATES = new Set(["output-available", "output-error", "output-denied"]);

/**
 * True only for the terminal assistant message. B4 tools made Think's
 * continuation turns reachable: an interim turn can be "completed" with some
 * text followed by a server-tool call, then the auto-continuation appends the
 * final text to the same message (same message id). Pushing on that interim
 * message would claim the ledger and suppress the final notification.
 *
 * A message is terminal when there is text after its last tool part and every
 * tool part is settled (no approval/open call waiting). No tool parts at all is
 * the normal chat-only case and counts as terminal.
 */
export function isTerminalAssistantMessage(message: { parts?: readonly unknown[] } | null | undefined): boolean {
  const parts = (message?.parts ?? []) as Array<{ type?: string; text?: string; state?: string }>;
  let lastTool = -1;
  for (let i = 0; i < parts.length; i++) {
    const type = parts[i]?.type;
    if (typeof type === "string" && (type === "dynamic-tool" || type.startsWith("tool-"))) lastTool = i;
  }
  const hasTextAfter = parts.slice(lastTool + 1).some((p) => p?.type === "text" && typeof p.text === "string" && p.text.trim().length > 0);
  if (!hasTextAfter) return false;
  for (let i = 0; i <= lastTool; i++) {
    const part = parts[i];
    const type = part?.type;
    if (typeof type === "string" && (type === "dynamic-tool" || type.startsWith("tool-")) && !SETTLED_TOOL_STATES.has(part?.state ?? "")) {
      return false;
    }
  }
  return true;
}

/** A finished, non-empty, terminal reply with no approval left pending. */
export function shouldSendReplyPush(input: {
  status: string;
  text: string;
  hasVisibleConnection: boolean;
  alreadySent: boolean;
  hasPendingApproval?: boolean;
  /** When provided, false skips an interim assistant message (B4 tool continuation). */
  terminal?: boolean;
}): boolean {
  return (
    input.status === "completed" &&
    input.text.trim().length > 0 &&
    !input.hasVisibleConnection &&
    !input.alreadySent &&
    !input.hasPendingApproval &&
    input.terminal !== false
  );
}

/**
 * The ledger identity for a reply. Think continuation turns get new request
 * ids but keep the same assistant message id, so the message id is the sound
 * identity; fall back to requestId only for a result without a message id.
 */
export function replyPushLedgerKey(result: { requestId: string; message?: { id?: string } }): string {
  return result.message?.id ? `message:${result.message.id}` : `request:${result.requestId}`;
}
