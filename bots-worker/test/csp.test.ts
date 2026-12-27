import test from "node:test";
import assert from "node:assert/strict";
import { CSP } from "../src/csp.ts";

const directive = (csp: string, name: string) => csp.split("; ").find((part) => part.startsWith(`${name} `));

test("bot responses allow framing only by the portal", () => {
  const frameAncestors = directive(CSP, "frame-ancestors");
  assert.equal(frameAncestors, "frame-ancestors https://ptechsolutions.net");
  assert.doesNotMatch(frameAncestors ?? "", /\*|'none'/);
  assert.equal(CSP.match(/frame-ancestors/g)?.length, 1);
  assert.match(CSP, /default-src 'self'/);
});
