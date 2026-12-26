import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { publicConfig, validateManifest } from "../src/manifest.ts";

const poppy = JSON.parse(readFileSync(new URL("../manifest/poppy.json", import.meta.url), "utf8"));

test("the Poppy manifest is valid and its public config never exposes the prompt or model config", () => {
  assert.equal(validateManifest(poppy), true);
  const pub = publicConfig(poppy) as unknown as Record<string, unknown>;
  assert.equal(pub.name, "Poppy");
  assert.equal(pub.slug, "poppy");
  assert.equal(pub.role, "Site assistant");
  assert.ok(Array.isArray(pub.starters) && pub.starters.length > 0);
  assert.equal("persona" in pub, false);
  assert.equal("model" in pub, false);
  assert.equal(JSON.stringify(pub).includes("systemPrompt"), false);
  assert.equal(JSON.stringify(pub).includes("@cf/"), false);
});

test("a manifest without the contract fields is rejected", () => {
  const bad = { ...poppy, slug: "Bad Slug!" };
  assert.equal(validateManifest(bad), false);
  assert.equal(validateManifest({ ...poppy, model: undefined }), false);
  assert.equal(validateManifest(null), false);
});
