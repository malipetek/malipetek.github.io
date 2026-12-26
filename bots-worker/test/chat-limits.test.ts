// F1/R2: the client pre-check uses the very same caps as the server gate.
import test from "node:test";
import assert from "node:assert/strict";
import { LIMIT_MESSAGES, LIMITS } from "../src/limits.ts";
import { nextTurnLimit } from "../src/client/chat-limits.ts";

const msg = (text: string) => ({ id: "x", role: "user", parts: [{ type: "text", text }] });

test("client precheck: a 200-message conversation blocks the 201st before sending", () => {
  const history = Array.from({ length: LIMITS.maxContextMessages }, (_, i) => msg(`hi ${i}`));
  const notice = nextTurnLimit(history, "one more");
  assert.equal(notice, LIMIT_MESSAGES.contextTooLarge);
  assert.equal(nextTurnLimit(history.slice(0, -1), "one more"), null, "200 total is still allowed");
});

test("client precheck: the 80k-char context boundary and the 4000-char message boundary are exact", () => {
  // 21 x 3800 = 79,800 chars, each below the per-message 4000-char cap.
  const many = Array.from({ length: 21 }, () => msg("x".repeat(3800)));
  assert.equal(nextTurnLimit(many, "y".repeat(200)), null, "exactly 80,000 chars is allowed");
  assert.equal(nextTurnLimit(many, "y".repeat(201)), LIMIT_MESSAGES.contextTooLarge);
  assert.equal(nextTurnLimit([], "x".repeat(LIMITS.maxMessageChars)), null);
  assert.equal(nextTurnLimit([], "x".repeat(LIMITS.maxMessageChars + 1)), LIMIT_MESSAGES.messageTooLong);
  assert.equal(nextTurnLimit([], "hello"), null);
});
