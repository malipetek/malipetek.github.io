import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const require = createRequire(import.meta.url);
const Sigil = require("../scripts/sigil.cjs");
const BUILD = join(import.meta.dirname, "..", "build", "poppy", "site");

test("the Familiar generator is deterministic per seed and changes with a different seed", () => {
  const a = Sigil.renderSvg("poppy", { id: "x", variant: "tile", size: 64 });
  const b = Sigil.renderSvg("poppy", { id: "x", variant: "tile", size: 64 });
  const c = Sigil.renderSvg("towner", { id: "x", variant: "tile", size: 64 });
  assert.equal(a, b);
  assert.notEqual(a, c);
  assert.match(Sigil.accentCss("poppy"), /--ui-accent:#ff5a1f/);
});

test("the icon outputs are the B0 set (nine files + accent.css)", () => {
  const files = Sigil.outputs("poppy").map((o: { file: string }) => o.file);
  assert.deepEqual(files, [
    "favicon.svg",
    "favicon-32.png",
    "favicon-16.png",
    "favicon.ico",
    "apple-touch-icon.png",
    "icon-192.png",
    "icon-512.png",
    "icon-maskable-512.png",
    "badge-96.png",
  ]);
});

test("the built Poppy deploy contains the icon set at the contract dimensions", () => {
  if (!existsSync(join(BUILD, "icons", "icon-512.png"))) return; // build with `node scripts/build.mjs poppy`
  const dims: Record<string, [number, number]> = {
    "favicon-16.png": [16, 16],
    "favicon-32.png": [32, 32],
    "apple-touch-icon.png": [180, 180],
    "icon-192.png": [192, 192],
    "icon-512.png": [512, 512],
    "icon-maskable-512.png": [512, 512],
    "badge-96.png": [96, 96],
  };
  for (const [name, [w, h]] of Object.entries(dims)) {
    const png = readFileSync(join(BUILD, "icons", name));
    assert.equal(png.readUInt32BE(16), w, name);
    assert.equal(png.readUInt32BE(20), h, name);
  }
  const ico = readFileSync(join(BUILD, "icons", "favicon.ico"));
  assert.equal(ico.readUInt16LE(2), 1);
  assert.equal(ico.readUInt16LE(4), 2);
  const html = readFileSync(join(BUILD, "index.html"), "utf8");
  assert.match(html, /rel="manifest"/);
  assert.match(html, /href="\/accent\.css"/);
  const sw = readFileSync(join(BUILD, "sw.js"), "utf8");
  assert.match(sw, /ptech-bot-/);
  assert.match(sw, /"\/app\.js"/);
  assert.equal(sw.includes("/api/"), true);
});
