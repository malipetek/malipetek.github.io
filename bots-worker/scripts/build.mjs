/**
 * Build one bot's immutable deploy from its manifest.
 *
 *   node scripts/build.mjs poppy
 *
 * Output: build/<slug>/site/... (the files), build/<slug>/manifest.json (the
 * deploy manifest, sha256 of its bytes = the deploy id), build/<slug>/deploy-id.txt.
 * Everything is generated from manifest/<slug>.json: the index.html copy, the
 * webmanifest, accent.css, the nine Familiar icon files, sw.js precache list
 * and the bundled app.js. Rasterising the SVG icons uses the same Playwright
 * Chrome as the B0 reference generator.
 */
import { build as esbuild } from "esbuild";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { cleanSlug } from "../../shared/slugs.ts";
import { validateWorkflow } from "../src/workflow.ts";
import { firstSecretField, validateManifest } from "../src/manifest.ts";

const here = dirname(fileURLToPath(import.meta.url));
export const ROOT = resolve(here, "..");
const require = createRequire(import.meta.url);
const Sigil = require(join(here, "sigil.cjs"));

const CHROME = process.env.CHROME_PATH || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

export function loadManifest(slug) {
  return JSON.parse(readFileSync(join(ROOT, "manifest", `${slug}.json`), "utf8"));
}

export function assertManifest(manifest, slug) {
  const fail = (msg) => {
    throw new Error(`manifest/${slug}.json: ${msg}`);
  };
  if (manifest.slug !== slug) fail(`slug is "${manifest.slug}"`);
  if (cleanSlug(manifest.slug) !== manifest.slug) fail("slug must be 3–63 chars, lowercase alphanumeric/hyphen, no -- and not reserved");
  if (!manifest.name || manifest.name.length > 30) fail("name must be 1..30 chars");
  if (manifest.name.length > 12) fail("short_name (name) must be <= 12 chars for a home-screen label");
  if (!manifest.role) fail("role is required");
  if (!manifest.description) fail("description is required");
  if (!manifest.icon?.seed) fail("icon.seed is required");
  if (!manifest.persona?.systemPrompt || !manifest.persona?.greeting || !manifest.persona?.descriptor) fail("persona.systemPrompt/greeting/descriptor required");
  if (!Array.isArray(manifest.starters)) fail("starters must be an array");
  if (typeof manifest.features?.attachments !== "boolean") fail("features.attachments must be boolean");
  if (!manifest.model?.provider || !manifest.model?.model) fail("model.provider and model.model required");
  if (manifest.access !== "link") fail('access must be "link" in v1');
  const secretField = firstSecretField(manifest);
  if (secretField) fail(`a manifest must not carry a secret (${secretField}); use apiTokenRef`);
  if (!validateManifest(manifest)) fail("manifest model binding or workflow is invalid (see src/manifest.ts)");
  const workflowError = validateWorkflow(manifest.workflow);
  if (workflowError) fail(`workflow: ${workflowError}`);
}

function htmlEscape(value) {
  return String(value).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".woff2": "font/woff2",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

function typeFor(path) {
  const dot = path.lastIndexOf(".");
  return TYPES[path.slice(dot)] ?? "application/octet-stream";
}

function sha256(buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

function icoFromPngs(pngPaths) {
  // PNG-in-ICO container (Windows Vista+): one directory entry per PNG, no re-encode.
  const blobs = pngPaths.map((p) => readFileSync(p));
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(blobs.length, 4);
  let offset = 6 + 16 * blobs.length;
  const entries = [];
  for (let i = 0; i < blobs.length; i++) {
    const entry = Buffer.alloc(16);
    const sizeCode = i === 0 ? 16 : 32;
    entry.writeUInt8(sizeCode === 256 ? 0 : sizeCode, 0);
    entry.writeUInt8(sizeCode === 256 ? 0 : sizeCode, 1);
    entry.writeUInt8(0, 2);
    entry.writeUInt8(0, 3);
    entry.writeUInt16LE(1, 4);
    entry.writeUInt16LE(32, 6);
    entry.writeUInt32LE(blobs[i].length, 8);
    entry.writeUInt32LE(offset, 12);
    entries.push(entry);
    offset += blobs[i].length;
  }
  return Buffer.concat([header, ...entries, ...blobs]);
}

async function makeIcons(seed, dir, chromium) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "favicon.svg"), Sigil.renderSvg(seed, { id: "fav", variant: "tile", size: 64 }) + "\n");
  writeFileSync(join(dir, "accent.css"), Sigil.accentCss(seed) + "\n");

  const browser = await chromium.launch({
    executablePath: existsSync(CHROME) ? CHROME : undefined,
    headless: true,
  });
  try {
    const page = await browser.newPage({ viewport: { width: 512, height: 512 }, deviceScaleFactor: 1 });
    for (const spec of Sigil.outputs(seed)) {
      if (spec.ico) continue;
      if (spec.px == null) continue;
      const svg = Sigil.renderSvg(seed, { id: spec.file.replace(/\W/g, ""), variant: spec.variant, compact: !!spec.compact, size: spec.px });
      await page.setViewportSize({ width: spec.px, height: spec.px });
      await page.setContent(
        "<!doctype html><html><head><meta charset='utf-8'><style>html,body{margin:0;padding:0;background:transparent}" +
          `svg{display:block;width:${spec.px}px;height:${spec.px}px}</style></head><body>${svg}</body></html>`,
      );
      await page.screenshot({
        path: join(dir, spec.file),
        omitBackground: true,
        clip: { x: 0, y: 0, width: spec.px, height: spec.px },
      });
    }
    writeFileSync(join(dir, "favicon.ico"), icoFromPngs([join(dir, "favicon-16.png"), join(dir, "favicon-32.png")]));
  } finally {
    await browser.close();
  }
}

function walk(dir, base = dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(full, base));
    else out.push(relative(base, full).split("\\").join("/"));
  }
  return out.sort();
}

function swTemplate(buildId, precache) {
  return readFileSync(join(ROOT, "template", "sw.js"), "utf8")
    .replace("__BUILD__", buildId)
    .replace("__PRECACHE__", JSON.stringify(precache));
}

export async function buildBot(slug, manifestOverride = null) {
  // B5: the queue supplies the frozen manifest saved with the build row. The
  // CLI continues to use manifest/<slug>.json, via the same validation/path.
  const manifest = manifestOverride ? structuredClone(manifestOverride) : loadManifest(slug);
  assertManifest(manifest, slug);

  const out = join(ROOT, "build", slug);
  rmSync(out, { recursive: true, force: true });
  const site = join(out, "site");
  mkdirSync(site, { recursive: true });

  // ——— bundle the client (React + useAgentChat), no sourcemap in prod ———
  // B2R: JS/CSS are content-hashed so a pointer move can never pair new HTML
  // with an old, still-cached bundle. The old hashed files stay in the old
  // deploy manifest, so a rollback keeps working.
  await esbuild({
    entryPoints: [join(ROOT, "src/client/main.tsx")],
    bundle: true,
    format: "esm",
    platform: "browser",
    target: "es2022",
    jsx: "automatic",
    minify: true,
    define: { "process.env.NODE_ENV": '"production"' },
    outfile: join(site, "app.js"),
    logLevel: "silent",
  });
  const jsHash = sha256(readFileSync(join(site, "app.js"))).slice(0, 8);
  const jsFile = `app.${jsHash}.js`;
  renameSync(join(site, "app.js"), join(site, jsFile));

  cpSync(join(ROOT, "template/app.css"), join(site, "app.css"));
  const cssHash = sha256(readFileSync(join(site, "app.css"))).slice(0, 8);
  const cssFile = `app.${cssHash}.css`;
  renameSync(join(site, "app.css"), join(site, cssFile));
  cpSync(join(ROOT, "template/fonts"), join(site, "fonts"), { recursive: true });

  const { chromium } = await import("playwright-core");
  await makeIcons(manifest.icon.seed, join(site, "icons"), chromium);
  // index.html links the accent at the root (design §1.4); the generator writes it beside the icons.
  writeFileSync(join(site, "accent.css"), Sigil.accentCss(manifest.icon.seed) + "\n");
  rmSync(join(site, "icons", "accent.css"), { force: true });
  const accentHash = sha256(readFileSync(join(site, "accent.css"))).slice(0, 8);
  const accentFile = `accent.${accentHash}.css`;
  renameSync(join(site, "accent.css"), join(site, accentFile));
  // browsers still ask for /favicon.ico by themselves (design §1.6)
  cpSync(join(site, "icons", "favicon.ico"), join(site, "favicon.ico"));

  // ——— generated webmanifest + accent links ———
  writeFileSync(
    join(site, "manifest.webmanifest"),
    JSON.stringify(
      {
        name: `${manifest.name} — ${manifest.role}`,
        short_name: manifest.name,
        description: manifest.description,
        id: "/",
        start_url: "/",
        scope: "/",
        display: "standalone",
        background_color: "#ffffff",
        theme_color: "#ffffff",
        icons: [
          { src: "/icons/icon-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
          { src: "/icons/icon-512.png", sizes: "512x512", type: "image/png", purpose: "any" },
          { src: "/icons/icon-maskable-512.png", sizes: "512x512", type: "image/png", purpose: "maskable" },
        ],
      },
      null,
      2,
    ) + "\n",
  );

  // ——— index.html from the template, manifest fields escaped ———
  const html = readFileSync(join(ROOT, "template/index.html"), "utf8")
    .replaceAll("%%NAME%%", htmlEscape(manifest.name))
    .replaceAll("%%ROLE%%", htmlEscape(manifest.role))
    .replaceAll("%%DESCRIPTION%%", htmlEscape(manifest.description))
    .replaceAll('href="/accent.css"', `href="/${accentFile}"`)
    .replaceAll('href="/app.css"', `href="/${cssFile}"`)
    .replaceAll('src="/app.js"', `src="/${jsFile}"`);
  writeFileSync(join(site, "index.html"), html);

  // ——— build id: the manifest content hash ———
  const builtAt = new Date().toISOString();
  writeFileSync(join(site, "build.json"), JSON.stringify({ slug, builtAt, source: "bots-worker" }) + "\n");

  // The sw.js precache is the whole shell: no /api/*, no chat, no build breadcrumb.
  const shellFiles = walk(site).filter((p) => p !== "sw.js" && p !== "build.json");
  const precache = ["/", ...shellFiles.filter((p) => p !== "index.html").map((p) => `/${p}`)];
  // BUILD is a hash of the shell bytes (not builtAt): any content change makes
  // a byte-different sw.js, so the browser installs the new worker and drops
  // the old cache. Two builds of identical content share a cache (fine).
  const cacheHash = sha256(
    Buffer.from(shellFiles.map((p) => `${p}:${sha256(readFileSync(join(site, p)))}`).join("\n")),
  ).slice(0, 12);
  writeFileSync(join(site, "sw.js"), swTemplate(cacheHash, precache));

  // ——— the deploy manifest (files + sha256 + sizes + type) ———
  const files = {};
  for (const path of walk(site)) {
    const body = readFileSync(join(site, path));
    files[path] = { sha: sha256(body), size: statSync(join(site, path)).size, type: typeFor(path) };
  }
  // B5 deploy manifest: keep the historical model too, and carry the exact
  // frozen manifest snapshot + its SHA. The snapshot is what rollback restores;
  // runtime content is overlaid with the current saved model per §15.4.
  const manifestText = JSON.stringify(manifest);
  const manifestSha = sha256(Buffer.from(manifestText));
  const finalManifest = JSON.stringify({ slug, builtAt, model: manifest.model, manifestSha, manifest, files }, null, 1) + "\n";
  const finalId = sha256(Buffer.from(finalManifest)).slice(0, 32);

  writeFileSync(join(out, "manifest.json"), finalManifest);
  writeFileSync(join(out, "deploy-id.txt"), finalId + "\n");
  return { slug, deployId: finalId, dir: out, files: Object.keys(files).length, manifestSha, manifest };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const slug = process.argv[2];
  if (!slug) {
    console.error("usage: node scripts/build.mjs <slug>");
    process.exit(1);
  }
  const result = await buildBot(slug);
  console.log(`built ${result.slug} → ${result.deployId} (${result.files} files) in build/${result.slug}/`);
}
