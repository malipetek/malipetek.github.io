#!/usr/bin/env node
/**
 * B5 bot preview builder — the Node runner that claims a queued bot_builds
 * row, runs the existing Chrome + esbuild builder from the frozen manifest,
 * uploads the immutable R2 deploy, and records the result.
 *
 *   node scripts/build-queue.mjs --once [--slug poppy]
 *   node scripts/build-queue.mjs --watch 5
 *
 * Requires CF_API_TOKEN (D1 Edit + R2 write). It is a documented equivalent of
 * a queue consumer: the Worker only enqueues, so a machine with Chrome must run
 * this loop to turn queued rows into preview deploys.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { d1, d1Batch, r2Exists, r2Put } from "./cf.mjs";
import { buildBot, ROOT } from "./build.mjs";
import { blobKey, deployIdFor, verifyDeployManifest } from "./deploy-integrity.mjs";

const STALE_MS = 15 * 60 * 1000;
const STALE_ERROR = "The builder stopped before finishing. Retry the build.";

function redact(error) {
  const text = String(error?.message ?? error ?? "").replace(/\s+/g, " ").trim();
  if (!text) return "The preview build failed. Retry the build.";
  return text
    .replace(/(token|secret|password|authorization|bearer)\s*[:=]\s*\S+/gi, "$1: [redacted]")
    .replace(/\b[a-f0-9]{40,}\b/gi, "[redacted]")
    .slice(0, 500);
}

async function recordBuildEvent(build, action, detail) {
  const bot = (await d1("SELECT project_id FROM bots WHERE slug = ?", [build.slug])).results[0];
  if (!bot) return;
  await d1(
    "INSERT INTO bot_events (slug, project_id, action, actor, actor_role, via, detail, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    [build.slug, bot.project_id, action, "builder", "system", "builder", JSON.stringify(detail ?? {}), Date.now()],
  );
}

/**
 * B5R: the builder's entire success path is ONE D1 REST multi-statement
 * transaction. D1's HTTP API rejects bound parameters for multi-statement
 * calls, so d1Batch renders literals; the immediate guard INSERT evaluates
 * changes() for the preceding UPDATE and its CHECK constraint aborts the
 * transaction when that UPDATE matched zero rows. Thus no crash boundary can
 * leave a deploy without a ready attempt or a ready attempt without a pointer.
 */
export function buildReadyStatements(build, result, upload, now = Date.now()) {
  return [
    {
      sql: `INSERT INTO bot_deploys (id, slug, files, bytes, created_at, manifest, manifest_sha)
            VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING`,
      params: [result.deployId, build.slug, upload.files, upload.bytes, now, build.manifest, result.manifestSha],
    },
    {
      sql: `UPDATE bot_builds SET status = 'ready', deploy_id = ?, error = NULL, finished_at = ?
             WHERE id = ? AND status = 'building'`,
      params: [result.deployId, now, build.id],
    },
    { sql: `INSERT INTO _b5_write_guards (ok) SELECT CASE WHEN changes() = 1 THEN 1 ELSE 0 END` },
    {
      sql: `UPDATE bots SET preview_deploy = ?, preview_manifest = ?, updated_at = ?
             WHERE slug = ? AND state = 'ready'`,
      params: [result.deployId, build.manifest, now, build.slug],
    },
    {
      sql: `INSERT INTO bot_events (slug, project_id, action, actor, actor_role, via, detail, created_at)
            SELECT ?, (SELECT project_id FROM bots WHERE slug = ?), 'build_ready', 'builder', 'system', 'builder',
                   json_object('buildId', ?, 'deployId', ?, 'manifestSha', ?, 'pointerMoved',
                               CASE WHEN changes() = 1 THEN 1 ELSE 0 END), ?
            WHERE EXISTS (SELECT 1 FROM bots WHERE slug = ?)`,
      params: [build.slug, build.slug, build.id, result.deployId, result.manifestSha, now, build.slug],
    },
    { sql: `DELETE FROM _b5_write_guards` },
  ];
}

export function buildFailedStatements(build, message, now = Date.now()) {
  return [
    {
      sql: `UPDATE bot_builds SET status = 'failed', error = ?, finished_at = ?
             WHERE id = ? AND status = 'building'`,
      params: [message, now, build.id],
    },
    {
      sql: `INSERT INTO bot_events (slug, project_id, action, actor, actor_role, via, detail, created_at)
            SELECT ?, (SELECT project_id FROM bots WHERE slug = ?), 'build_failed', 'builder', 'system', 'builder', ?, ?
            WHERE changes() = 1`,
      params: [build.slug, build.slug, JSON.stringify({ buildId: build.id, error: message }), now],
    },
  ];
}

/** Fail any claimed build that went 15 minutes without a finish. */
async function failStaleBuilds() {
  const cutoff = Date.now() - STALE_MS;
  const stale = (await d1(
    "SELECT id, slug FROM bot_builds WHERE status = 'building' AND (started_at IS NULL OR started_at < ?)",
    [cutoff],
  )).results;
  for (const row of stale) {
    const done = await d1(
      "UPDATE bot_builds SET status = 'failed', error = ?, finished_at = ? WHERE id = ? AND status = 'building'",
      [STALE_ERROR, Date.now(), row.id],
    );
    if (done.meta.changes) await recordBuildEvent({ slug: row.slug, id: row.id }, "build_failed", { error: STALE_ERROR });
  }
  return stale.length;
}

async function uploadDeploy(slug, result) {
  const manifestText = readFileSync(join(result.dir, "manifest.json"), "utf8");
  const manifest = JSON.parse(manifestText);
  verifyDeployManifest(slug, manifestText, result.deployId);
  if (result.deployId !== deployIdFor(manifestText)) throw new Error("build is stale: deploy id does not match manifest bytes");
  if (!manifest.manifest || manifest.manifestSha !== result.manifestSha) throw new Error("build manifest snapshot is missing or inconsistent");
  for (const [path, entry] of Object.entries(manifest.files)) {
    const body = readFileSync(join(result.dir, "site", path));
    const digest = createHash("sha256").update(body).digest("hex");
    if (digest !== entry.sha) throw new Error(`build is inconsistent: ${path} (sha mismatch)`);
    await r2Put(`bots/${slug}/blobs/${entry.sha}`, body, entry.type);
  }
  for (const sha of new Set(Object.values(manifest.files).map((entry) => entry.sha))) {
    if (!(await r2Exists(blobKey(slug, sha)))) throw new Error("build upload is incomplete: a blob is missing from storage");
  }
  await r2Put(`bots/${slug}/deploys/${result.deployId}/manifest.json`, manifestText, "application/json");
  return { manifestText, manifest, bytes: Object.values(manifest.files).reduce((sum, entry) => sum + entry.size, 0), files: Object.keys(manifest.files).length };
}

export async function processBuild(build, io = {}) {
  const query = io.query ?? d1;
  const batch = io.batch ?? d1Batch;
  const runBuild = io.buildBot ?? buildBot;
  const upload = io.uploadDeploy ?? uploadDeploy;
  const clock = io.now ?? Date.now;
  // Claim only the queued row. Another runner may have won the race.
  const claimed = await query(
    "UPDATE bot_builds SET status = 'building', started_at = ? WHERE id = ? AND status = 'queued'",
    [clock(), build.id],
  );
  if (!claimed.meta.changes) return false;
  const frozen = JSON.parse(build.manifest);
  try {
    const result = await runBuild(build.slug, frozen);
    const uploaded = await upload(build.slug, result);
    // One D1 HTTP multi-statement transaction: deploy row, ready attempt,
    // preview pointer and evidence all commit together or not at all.
    await batch(buildReadyStatements(build, result, uploaded, clock()));
    return true;
  } catch (error) {
    const message = redact(error);
    await batch(buildFailedStatements(build, message, clock()));
    return true;
  }
}

export async function buildOnce({ slug = null, log = console } = {}) {
  await failStaleBuilds();
  const queued = slug
    ? await d1("SELECT * FROM bot_builds WHERE status = 'queued' AND slug = ? ORDER BY requested_at ASC, rowid ASC LIMIT 1", [slug])
    : await d1("SELECT * FROM bot_builds WHERE status = 'queued' ORDER BY requested_at ASC, rowid ASC LIMIT 1");
  const build = queued.results[0];
  if (!build) return false;
  log.log(`building ${build.slug} attempt ${build.id}`);
  const did = await processBuild(build);
  if (did) log.log(`finished ${build.slug} attempt ${build.id}`);
  return did;
}

async function main() {
  const args = process.argv.slice(2);
  const index = args.indexOf("--slug");
  const slug = index >= 0 ? args[index + 1] : null;
  if (args.includes("--watch")) {
    const seconds = Number(args[args.indexOf("--watch") + 1]);
    const wait = Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : 5000;
    for (;;) {
      try { await buildOnce({ slug }); } catch (error) { console.error(redact(error)); }
      await new Promise((resolve) => setTimeout(resolve, wait));
    }
  }
  if (args.includes("--once")) {
    await buildOnce({ slug });
    return;
  }
  console.error("usage: node scripts/build-queue.mjs --once [--slug poppy] | --watch [seconds]");
  process.exit(1);
}

if (process.argv[1] && new URL(`file://${process.argv[1]}`).href === import.meta.url) {
  await main();
}
