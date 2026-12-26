import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { cleanSlug, RESERVED_SLUGS } from "../../shared/slugs.ts";
import { validateManifest } from "../src/manifest.ts";
import { assertManifest } from "../scripts/build.mjs";

const poppy = JSON.parse(readFileSync(new URL("../manifest/poppy.json", import.meta.url), "utf8"));

test("one slug rule set: min 3, no --, reserved host labels refused", () => {
  assert.equal(cleanSlug("poppy"), "poppy");
  assert.equal(cleanSlug("  Rosa-Florist "), "rosa-florist");
  for (const bad of ["ab", "a", "", "a--b", "poppy--preview", "-x-", "x-", "a b", "x.y", "www", "api", "admin", "portal", "mail", "preview", "sites"]) {
    assert.equal(cleanSlug(bad), null, String(bad));
  }
  for (const reserved of RESERVED_SLUGS) assert.equal(cleanSlug(reserved), null);
});

test("the manifest validator and build assert share the rule (poppy--preview and reserved labels cannot pass)", () => {
  assert.equal(validateManifest(poppy), true);
  for (const slug of ["poppy--preview", "www", "api", "ab"]) {
    assert.equal(validateManifest({ ...poppy, slug }), false, slug);
    assert.throws(() => assertManifest({ ...poppy, slug }, slug), /slug must be/);
  }
  assert.doesNotThrow(() => assertManifest(poppy, "poppy"));
});
