#!/usr/bin/env node
/**
 * B2 bots CLI — seed, build, deploy and rollback one bot from manifest/<slug>.json.
 *
 *   node scripts/bots.mjs seed poppy
 *   node scripts/bots.mjs build poppy
 *   node scripts/bots.mjs deploy poppy --channel preview
 *   node scripts/bots.mjs promote poppy <deployId> --channel production
 *   node scripts/bots.mjs rollback poppy <deployId>        # production pointer
 *   node scripts/bots.mjs status poppy
 *
 * Needs CF_API_TOKEN (D1 Edit + R2 write) and optionally CF_ACCOUNT_ID.
 * Deploys are immutable in R2: bots/<slug>/deploys/<id>/manifest.json and
 * bots/<slug>/blobs/<sha256>. Moving preview/production only moves a D1 pointer.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { d1, r2Exists, r2GetText, r2Put } from "./cf.mjs";
import { assertManifest, buildBot, loadManifest, ROOT } from "./build.mjs";
import { blobKey, deployIdFor, verifyDeployManifest } from "./deploy-integrity.mjs";

const here = dirname(fileURLToPath(import.meta.url));

function arg(name, fallback) {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : fallback;
}

function channelArg(defaultChannel = "preview") {
  const value = arg("channel", defaultChannel);
  if (value !== "preview" && value !== "production") throw new Error("--channel must be preview|production");
  return value;
}

async function seed(slug) {
  const manifest = loadManifest(slug);
  // the same validation build uses (slug rules, fields, no secret in a manifest)
  assertManifest(manifest, slug);
  const now = Date.now();
  const manifestText = JSON.stringify(manifest);
  const existing = await d1("SELECT slug FROM sites WHERE slug = ?", [slug]);
  if (existing.results.length > 0) throw new Error(`slug "${slug}" already belongs to a site — pick another slug`);
  await d1(
    `INSERT INTO bots (slug, name, manifest, state, created_at, updated_at)
     VALUES (?, ?, ?, 'ready', ?, ?)
     ON CONFLICT(slug) DO UPDATE SET name = excluded.name, manifest = excluded.manifest, state = 'ready', updated_at = excluded.updated_at`,
    [slug, manifest.name, manifestText, now, now],
  );
  console.log(`seeded bot ${slug} (${manifest.name}) in D1`);
}

async function deploy(slug, channel) {
  const dir = join(ROOT, "build", slug);
  if (!existsSync(join(dir, "manifest.json"))) throw new Error(`no build for ${slug}: run "node scripts/bots.mjs build ${slug}" first`);
  const manifestText = readFileSync(join(dir, "manifest.json"), "utf8");
  const manifest = JSON.parse(manifestText);
  const deployId = readFileSync(join(dir, "deploy-id.txt"), "utf8").trim();
  verifyDeployManifest(slug, manifestText, deployId);
  if (deployId !== deployIdFor(manifestText)) throw new Error("build is stale: deploy-id.txt does not match manifest.json");

  // immutable blobs + deploy manifest in R2, under the bots/ prefix only
  for (const [path, entry] of Object.entries(manifest.files)) {
    const body = readFileSync(join(dir, "site", path));
    const digest = createHash("sha256").update(body).digest("hex");
    if (digest !== entry.sha) throw new Error(`build is inconsistent: ${path} (sha mismatch)`);
    await r2Put(`bots/${slug}/blobs/${entry.sha}`, body, entry.type);
  }
  await verifyBlobsPresent(slug, manifest);
  await r2Put(`bots/${slug}/deploys/${deployId}/manifest.json`, manifestText, "application/json");
  const bytes = Object.values(manifest.files).reduce((sum, e) => sum + e.size, 0);
  await d1(
    "INSERT INTO bot_deploys (id, slug, files, bytes, created_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING",
    [deployId, slug, Object.keys(manifest.files).length, bytes, Date.now()],
  );
  await setPointer(slug, channel, deployId);
  console.log(`deployed ${slug} ${deployId} → ${channel} (${Object.keys(manifest.files).length} files, ${bytes} bytes)`);
}

async function setPointer(slug, channel, deployId) {
  const column = channel === "production" ? "production_deploy" : "preview_deploy";
  const result = await d1(`UPDATE bots SET ${column} = ?, updated_at = ? WHERE slug = ?`, [deployId, Date.now(), slug]);
  if (result.meta.changes === 0) throw new Error(`no bots row for ${slug} — run seed first`);
}

async function verifyBlobsPresent(slug, manifest) {
  const missing = [];
  for (const sha of new Set(Object.values(manifest.files).map((entry) => entry.sha))) {
    if (!(await r2Exists(blobKey(slug, sha)))) missing.push(sha);
  }
  if (missing.length) throw new Error(`deploy ${slug} is incomplete: ${missing.length} blob(s) missing (${missing[0].slice(0, 12)}…)`);
}

async function promote(slug, deployId, channel) {
  const text = await r2GetText(`bots/${slug}/deploys/${deployId}/manifest.json`);
  if (!text) throw new Error(`deploy ${deployId} is not in R2 for ${slug}`);
  const manifest = verifyDeployManifest(slug, text, deployId);
  await verifyBlobsPresent(slug, manifest);
  await setPointer(slug, channel, deployId);
  console.log(`moved ${slug} ${channel} → ${deployId}`);
}

async function status(slug) {
  const row = await d1("SELECT slug, name, state, preview_deploy, production_deploy, updated_at FROM bots WHERE slug = ?", [slug]);
  if (row.results.length === 0) throw new Error(`no bots row for ${slug}`);
  console.log(JSON.stringify(row.results[0], null, 2));
  const deploys = await d1("SELECT id, files, bytes, created_at FROM bot_deploys WHERE slug = ? ORDER BY created_at DESC LIMIT 20", [slug]);
  console.log("deploys:", JSON.stringify(deploys.results));
}

const [command, slug, third] = process.argv.slice(2).filter((a, i, all) => !a.startsWith("--") && !(i > 0 && all[i - 1].startsWith("--")));
const usage = `usage: node scripts/bots.mjs <seed|build|deploy|promote|rollback|status> <slug> [deployId] [--channel preview|production]`;

try {
  switch (command) {
    case "seed":
      await seed(slug);
      break;
    case "build": {
      const result = await buildBot(slug);
      console.log(`built ${result.slug} → ${result.deployId} (${result.files} files)`);
      break;
    }
    case "deploy":
      await deploy(slug, channelArg("preview"));
      break;
    case "promote":
      await promote(slug, third, channelArg("preview"));
      break;
    case "rollback":
      await promote(slug, third, "production");
      break;
    case "status":
      await status(slug);
      break;
    default:
      console.error(usage);
      process.exit(1);
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
