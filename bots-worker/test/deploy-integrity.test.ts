import test from "node:test";
import assert from "node:assert/strict";
import { deployIdFor, missingBlobShas, verifyDeployManifest } from "../scripts/deploy-integrity.mjs";

const manifest = { slug: "poppy", files: { "index.html": { sha: "a".repeat(64), size: 12 } } };
const text = JSON.stringify(manifest);

test("deploy id is recomputed from the manifest bytes (32 hex; B2 16-hex ids still accepted)", () => {
  const id = deployIdFor(text);
  assert.match(id, /^[0-9a-f]{32}$/);
  assert.equal(verifyDeployManifest("poppy", text, id).slug, "poppy");
  assert.equal(verifyDeployManifest("poppy", text, id.slice(0, 16)).slug, "poppy");
  assert.throws(() => verifyDeployManifest("poppy", text + " ", id), /does not match/);
  assert.throws(() => verifyDeployManifest("other", text, id), /says slug/);
  assert.throws(() => verifyDeployManifest("poppy", JSON.stringify({ ...manifest, files: {} }), id), /no files|does not match/);
  assert.throws(() => verifyDeployManifest("poppy", "not json", id), /not valid JSON/);
});

test("promote/rollback checks blob presence by sha", () => {
  assert.deepEqual(missingBlobShas(manifest, (sha: string) => sha === "a".repeat(64)), []);
  assert.deepEqual(missingBlobShas(manifest, () => false), ["a".repeat(64)]);
  assert.deepEqual(missingBlobShas({ files: { a: { sha: "a".repeat(64) }, b: { sha: "a".repeat(64) }, c: { sha: "b".repeat(64) } } }, (sha: string) => sha.startsWith("a")), ["b".repeat(64)]);
});
