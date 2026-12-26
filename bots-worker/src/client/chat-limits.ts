/**
 * F1/R2: run the same frame-size caps on the client before send() clears the
 * draft or calls chat.sendMessage(). That keeps a normal long conversation
 * (200 messages / 80k chars) out of the WebSocket gate entirely; the DO gate
 * still re-checks the real frame and now terminates it with a safe error if
 * a race or a direct socket reaches it.
 */
import { chatFrameLimit } from "../limits.ts";

export function nextTurnLimit(messages: readonly unknown[], text: string): string | null {
  const candidate = { id: "ptech-preflight-user", role: "user", parts: [{ type: "text", text }] };
  return chatFrameLimit({
    type: "cf_agent_use_chat_request",
    id: "ptech-preflight",
    init: { body: JSON.stringify({ messages: [...messages, candidate] }) },
  });
}
