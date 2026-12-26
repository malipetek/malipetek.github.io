import test from "node:test";
import assert from "node:assert/strict";
import { doName, signVisitor, visitorFromRequest, visitorCookie, readCookie, visitorCookieCount, VISITOR_COOKIE, LEGACY_VISITOR_COOKIE, expireLegacyVisitorCookies } from "../src/visitor.ts";

const SECRET = "test-secret-that-is-long-enough";

test("a signed visitor cookie verifies and a tampered one does not", async () => {
  const visitorId = crypto.randomUUID();
  const value = await signVisitor(SECRET, visitorId);
  assert.equal(await visitorFromRequest(SECRET, `a=1; ${VISITOR_COOKIE}=${value}; b=2`), visitorId);

  const [id, sig] = value.split(".");
  const other = crypto.randomUUID();
  assert.equal(await visitorFromRequest(SECRET, `${VISITOR_COOKIE}=${other}.${sig}`), null, "a swapped id must not verify");
  assert.equal(await visitorFromRequest("another-secret", `${VISITOR_COOKIE}=${value}`), null, "another secret must not verify");
  const changedFirst = sig[0].toLowerCase() === "x" ? "y" : "x";
  assert.equal(await visitorFromRequest(SECRET, `${VISITOR_COOKIE}=${id}.${changedFirst}${sig.slice(1)}`), null, "a changed signature must not verify");
  assert.equal(await visitorFromRequest(SECRET, `${VISITOR_COOKIE}=${other}`), null, "a bare id is not a credential");
  assert.equal(await visitorFromRequest(SECRET, null), null);
});

test("the legacy plain cookie name is ignored (a sibling Domain cookie cannot pick a visitor)", async () => {
  const visitorId = crypto.randomUUID();
  const value = await signVisitor(SECRET, visitorId);
  assert.equal(await visitorFromRequest(SECRET, `${LEGACY_VISITOR_COOKIE}=${value}`), null);
  assert.equal(await visitorFromRequest(SECRET, `${LEGACY_VISITOR_COOKIE}=${value}; ${VISITOR_COOKIE}=${value}`), visitorId);
  assert.equal(visitorCookieCount(`${VISITOR_COOKIE}=a; ${VISITOR_COOKIE}=b`), 2);
});

test("duplicate visitor cookie names are rejected as ambiguous, not first-wins", async () => {
  const a = crypto.randomUUID();
  const b = crypto.randomUUID();
  const va = await signVisitor(SECRET, a);
  const vb = await signVisitor(SECRET, b);
  const header = `${VISITOR_COOKIE}=${va}; ${VISITOR_COOKIE}=${vb}`;
  assert.equal(readCookie(header, VISITOR_COOKIE), null);
  assert.equal(await visitorFromRequest(SECRET, header), null);
  assert.equal(visitorCookieCount(header), 2);
});

test("the visitor cookie is the __Host- form: Secure, Path=/, no Domain", async () => {
  const value = await signVisitor(SECRET, crypto.randomUUID());
  const header = visitorCookie(value);
  assert.match(header, new RegExp(`^${VISITOR_COOKIE}=`));
  assert.match(header, /HttpOnly/);
  assert.match(header, /SameSite=Lax/);
  assert.match(header, /Secure/);
  assert.match(header, /Path=\//);
  assert.equal(/\bDomain=/i.test(header), false);
  const legacy = expireLegacyVisitorCookies();
  assert.equal(legacy.length, 2);
  assert.ok(legacy.every((h) => h.includes(LEGACY_VISITOR_COOKIE) && h.includes("Max-Age=0")));
});

test("SESSION_SECRET rotation keeps the visitor signed during the overlap and the DO name unchanged", async () => {
  const visitorId = crypto.randomUUID();
  const oldValue = await signVisitor("old-secret", visitorId);
  assert.equal(await visitorFromRequest("new-secret", `${VISITOR_COOKIE}=${oldValue}`, "old-secret"), visitorId);
  assert.equal(await visitorFromRequest("new-secret", `${VISITOR_COOKIE}=${oldValue}`), null);
  // doName has no secret argument at all: its name is derived from the random visitor id.
  const before = await doName("spike", "production", visitorId);
  assert.equal(before, await doName("spike", "production", visitorId));
  assert.equal(before.includes(visitorId), false);
  assert.match(before, /^v2:production:spike:[A-Za-z0-9_-]{32}$/);
  assert.notEqual(before, await doName("spike", "preview", visitorId));
  assert.notEqual(before, await doName("other", "production", visitorId));
  assert.notEqual(before, await doName("spike", "production", crypto.randomUUID()));
});
