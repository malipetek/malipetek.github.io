import test from "node:test";
import assert from "node:assert/strict";
import { doName, signVisitor, visitorFromRequest, visitorCookie, readCookie, VISITOR_COOKIE } from "../src/visitor.ts";

const SECRET = "test-secret-that-is-long-enough";

test("a signed visitor cookie verifies and a tampered one does not", async () => {
  const visitorId = crypto.randomUUID();
  const value = await signVisitor(SECRET, visitorId);
  assert.equal(await visitorFromRequest(SECRET, `a=1; ${VISITOR_COOKIE}=${value}; b=2`), visitorId);

  const [id, sig] = value.split(".");
  const other = crypto.randomUUID();
  assert.equal(await visitorFromRequest(SECRET, `${VISITOR_COOKIE}=${other}.${sig}`), null, "a swapped id must not verify");
  assert.equal(await visitorFromRequest("another-secret", `${VISITOR_COOKIE}=${value}`), null, "another secret must not verify");
  assert.equal(await visitorFromRequest(SECRET, `${VISITOR_COOKIE}=${id}.x${sig.slice(1)}`), null, "a changed signature must not verify");
  assert.equal(await visitorFromRequest(SECRET, `${VISITOR_COOKIE}=${other}`), null, "a bare id is not a credential");
  assert.equal(await visitorFromRequest(SECRET, null), null);
});

test("doName is deterministic per (bot, channel, visitor) and does not contain the visitor id", async () => {
  const a = crypto.randomUUID();
  const b = crypto.randomUUID();
  const name = await doName(SECRET, "spike", "production", a);
  assert.equal(name, await doName(SECRET, "spike", "production", a));
  assert.notEqual(name, await doName(SECRET, "spike", "production", b));
  assert.notEqual(name, await doName(SECRET, "other", "production", a));
  assert.notEqual(name, await doName(SECRET, "spike", "preview", a));
  assert.equal(name.includes(a), false);
  assert.match(name, /^v1:production:spike:[A-Za-z0-9_-]{32}$/);
});

test("cookie attributes are HttpOnly, SameSite=Lax, and Secure over https", async () => {
  const value = await signVisitor(SECRET, crypto.randomUUID());
  const header = visitorCookie(value, true);
  assert.match(header, /HttpOnly/);
  assert.match(header, /SameSite=Lax/);
  assert.match(header, /Secure/);
  assert.equal(readCookie(`x=1; ${VISITOR_COOKIE}=${value}`, VISITOR_COOKIE), value);
  assert.equal(readCookie(`x=1`, VISITOR_COOKIE), null);
});
