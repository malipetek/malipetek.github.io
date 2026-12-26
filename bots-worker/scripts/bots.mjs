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
 *   node scripts/bots.mjs gateway status poppy
 *   read -rs BOT_GATEWAY_TOKEN && export BOT_GATEWAY_TOKEN   # hidden input; not argv/history
 *   node scripts/bots.mjs gateway set poppy
 *   unset BOT_GATEWAY_TOKEN
 *   node scripts/bots.mjs gateway rotate poppy < token.txt   # stdin, not argv
 *   node scripts/bots.mjs gateway clear poppy
 *
 * B4 credential CLI reads the token ONLY from BOT_GATEWAY_TOKEN or stdin (never
 * argv) and the at-rest key from BOT_SECRET_KEY. It prints only the safe
 * status (account/gateway/model/version), never the token or ciphertext.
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
import { validateManifest } from "../src/manifest.ts";
import {
  deleteGatewayCredential,
  gatewayStatus,
  getGatewayCredential,
  gatewayRecordMatchesManifest,
  rotateGatewayCredential,
  setGatewayCredential,
} from "../src/gateway.ts";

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
  const current = (await d1("SELECT project_id FROM bots WHERE slug = ?", [slug])).results[0];
  const wanted = arg("project") || process.env.BOT_PROJECT_ID || current?.project_id;
  if (!wanted) throw new Error(`seed needs --project <project-slug-or-id> (or BOT_PROJECT_ID) on a new B5 database`);
  const project = (await d1("SELECT id FROM projects WHERE id = ? OR slug = ? LIMIT 1", [wanted, wanted])).results[0];
  if (!project) throw new Error(`no project matches "${wanted}"`);
  await d1(
    `INSERT INTO bots (slug, name, manifest, state, project_id, manifest_rev, manifest_updated_at, created_at, updated_at)
     VALUES (?, ?, ?, 'ready', ?, 1, ?, ?, ?)
     ON CONFLICT(slug) DO UPDATE SET name = excluded.name, manifest = excluded.manifest, state = 'ready',
       manifest_rev = bots.manifest_rev + 1, manifest_updated_at = excluded.manifest_updated_at, updated_at = excluded.updated_at`,
    [slug, manifest.name, manifestText, project.id, now, now, now],
  );
  console.log(`seeded bot ${slug} (${manifest.name}) in D1 under project ${project.id}`);
}

/** B5: read the frozen snapshot the build carried; its sha is the manifest digest. */
function snapshotOf(buildManifest) {
  if (!buildManifest.manifest || typeof buildManifest.manifest !== "object") {
    throw new Error("this build predates B5 manifest snapshots — rebuild it with the current scripts/build.mjs");
  }
  const text = JSON.stringify(buildManifest.manifest);
  const sha = createHash("sha256").update(text).digest("hex");
  if (buildManifest.manifestSha && buildManifest.manifestSha !== sha) throw new Error("build manifestSha does not match its manifest snapshot");
  return { text, sha };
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
  const snapshot = snapshotOf(manifest);
  await r2Put(`bots/${slug}/deploys/${deployId}/manifest.json`, manifestText, "application/json");
  const bytes = Object.values(manifest.files).reduce((sum, e) => sum + e.size, 0);
  await d1(
    "INSERT INTO bot_deploys (id, slug, files, bytes, created_at, manifest, manifest_sha) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING",
    [deployId, slug, Object.keys(manifest.files).length, bytes, Date.now(), snapshot.text, snapshot.sha],
  );
  await setPointer(slug, channel, deployId, snapshot.text);
  console.log(`deployed ${slug} ${deployId} → ${channel} (${Object.keys(manifest.files).length} files, ${bytes} bytes)`);
}

async function setPointer(slug, channel, deployId, manifestText) {
  const column = channel === "production" ? "production_deploy" : "preview_deploy";
  const snapshotColumn = channel === "production" ? "production_manifest" : "preview_manifest";
  const result = await d1(`UPDATE bots SET ${column} = ?, ${snapshotColumn} = ?, updated_at = ? WHERE slug = ?`, [deployId, manifestText, Date.now(), slug]);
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
  const snapshot = (await d1("SELECT manifest FROM bot_deploys WHERE id = ? AND slug = ?", [deployId, slug])).results[0]?.manifest;
  if (!snapshot) throw new Error(`deploy ${deployId} has no manifest snapshot — rebuild it before moving a pointer`);
  await setPointer(slug, channel, deployId, snapshot);
  console.log(`moved ${slug} ${channel} → ${deployId}`);
}

/**
 * Adapter so the same gateway credential functions the Worker uses (source of
 * truth) can run over the D1 REST helper. Never logs bind values.
 */
function restDb() {
  return {
    prepare(sql) {
      let params = [];
      const statement = {
        bind(...values) {
          params = values;
          return statement;
        },
        async first() {
          const result = await d1(sql, params);
          return result.results[0] ?? null;
        },
        async all() {
          const result = await d1(sql, params);
          return { success: true, results: result.results, meta: result.meta };
        },
        async run() {
          const result = await d1(sql, params);
          return { success: true, meta: result.meta };
        },
      };
      return statement;
    },
  };
}

async function readGatewayToken() {
  const fromEnv = process.env.BOT_GATEWAY_TOKEN;
  if (fromEnv) return fromEnv;
  if (!process.stdin.isTTY) {
    const chunks = [];
    for await (const chunk of process.stdin) chunks.push(chunk);
    const value = Buffer.concat(chunks).toString("utf8").trim();
    if (value) return value;
  }
  throw new Error(
    "no gateway token: set BOT_GATEWAY_TOKEN or pipe the token on stdin (the CLI never reads a token from argv)",
  );
}

async function botManifestFromD1(slug) {
  const row = (await d1("SELECT manifest FROM bots WHERE slug = ?", [slug])).results[0];
  if (!row) throw new Error(`no bots row for ${slug} — seed it first`);
  let manifest;
  try {
    manifest = JSON.parse(row.manifest);
  } catch {
    throw new Error(`bots.manifest for ${slug} is not valid JSON`);
  }
  if (!validateManifest(manifest)) throw new Error(`bots.manifest for ${slug} is not a valid B4 manifest`);
  return manifest;
}

function gatewayBindingFromManifest(manifest, slug) {
  if (manifest.model.provider !== "cloudflare-ai-gateway") {
    throw new Error(`manifest/${slug}.json model.provider is not "cloudflare-ai-gateway" — change the manifest and redeploy first`);
  }
  return {
    accountId: manifest.model.accountId,
    gateway: manifest.model.gateway,
    model: manifest.model.model,
    apiTokenRef: manifest.model.apiTokenRef,
  };
}

async function gatewayCommand(action, slug) {
  if (!action || !slug) throw new Error("usage: node scripts/bots.mjs gateway <set|rotate|status|clear> <slug>");
  if (action === "status") {
    const status = await gatewayStatus(restDb(), slug);
    if (status.configured) {
      try {
        const manifest = await botManifestFromD1(slug);
        const record = await getGatewayCredential(restDb(), slug);
        if (manifest.model.provider === "cloudflare-ai-gateway" && record) {
          status.manifestMatches = gatewayRecordMatchesManifest(record, manifest.model);
        }
      } catch {
        status.manifestMatches = false;
      }
    }
    console.log(JSON.stringify(status, null, 2));
    return;
  }
  if (action === "clear") {
    const status = await deleteGatewayCredential(restDb(), slug);
    console.log(JSON.stringify(status, null, 2));
    return;
  }
  if (action === "set" || action === "rotate") {
    const manifest = await botManifestFromD1(slug);
    const binding = gatewayBindingFromManifest(manifest, slug);
    const token = await readGatewayToken();
    const input = { ...binding, token };
    const status = action === "rotate"
      ? await rotateGatewayCredential(restDb(), slug, input, process.env.BOT_SECRET_KEY)
      : await setGatewayCredential(restDb(), slug, input, process.env.BOT_SECRET_KEY);
    console.log(JSON.stringify(status, null, 2));
    console.log(`gateway ${action === "rotate" ? "rotated" : "set"} for ${slug}; the token is not printed.`);
    return;
  }
  throw new Error("usage: node scripts/bots.mjs gateway <set|rotate|status|clear> <slug>");
}

async function status(slug) {
  const row = await d1("SELECT slug, name, state, preview_deploy, production_deploy, updated_at FROM bots WHERE slug = ?", [slug]);
  if (row.results.length === 0) throw new Error(`no bots row for ${slug}`);
  console.log(JSON.stringify(row.results[0], null, 2));
  const deploys = await d1("SELECT id, files, bytes, created_at FROM bot_deploys WHERE slug = ? ORDER BY created_at DESC LIMIT 20", [slug]);
  console.log("deploys:", JSON.stringify(deploys.results));
}

const [command, slug, third] = process.argv.slice(2).filter((a, i, all) => !a.startsWith("--") && !(i > 0 && all[i - 1].startsWith("--")));
const usage = `usage: node scripts/bots.mjs <seed|build|deploy|promote|rollback|status|gateway> ...\n       node scripts/bots.mjs gateway <set|rotate|status|clear> <slug>`;

try {
  switch (command) {
    case "gateway":
      await gatewayCommand(slug, third);
      break;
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
