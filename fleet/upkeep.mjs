/*
 * Upkeep: the node tidies up after its own runs, once a day and whenever the
 * portal asks (the `clean` maintenance command, e.g. when the disk runs low).
 *
 * Only what the node made is touched: a project's build folder
 * (`<slug>-build-<ticket>`) and a run's overflow folder
 * (`<slug>-ticket-<id>-run<run>`, used when the project's own folder was taken),
 * once untouched for a week and not in use. Each run's work lives on its
 * branch, so removing its folder loses nothing. Anything else under the
 * worktree root (a person's own worktrees) is left alone. Then every project
 * repo forgets worktrees that no longer exist, and discarded folders are swept.
 */
import { readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { discardDir, sweep } from './discard.mjs';
import { run } from './executors.mjs';

const DAY_MS = 86_400_000;

/** Whether `name` is a folder this node made for `slug`. Pure. */
export function isNodeFolder(name, slug) {
  if (!name.startsWith(`${slug}-`)) return false;
  return /^(build-\d+|(ticket|task)-\d+(-run\d+)?(-\d+)?)$/.test(name.slice(slug.length + 1));
}

/**
 * @param opts.worktreeRoot, opts.cloneRoot - the node's folders.
 * @param opts.projects - slug → { path }.
 * @param opts.inUse - folders a run or build holds now.
 * @returns what was done, in one line.
 */
export async function housekeep({ worktreeRoot, cloneRoot, projects, inUse = new Set(), olderThanDays = 7, now = Date.now(), log = () => {} }) {
  const slugs = Object.keys(projects ?? {}).sort((a, b) => b.length - a.length);
  let names = [];
  try { names = readdirSync(worktreeRoot); } catch { /* none yet */ }
  const removed = [];
  for (const name of names) {
    const slug = slugs.find((s) => isNodeFolder(name, s));
    if (!slug) continue;
    const dir = join(worktreeRoot, name);
    if (inUse.has(dir)) continue;
    let mtime = now;
    try { mtime = statSync(dir).mtimeMs; } catch { continue; }
    if (now - mtime < olderThanDays * DAY_MS) continue;
    discardDir(dir, log);
    removed.push(name);
  }
  let pruned = 0;
  for (const project of Object.values(projects ?? {})) {
    if (!project?.path) continue;
    const res = await run('git', ['worktree', 'prune'], { cwd: project.path }).catch(() => ({ code: 1 }));
    if (res.code === 0) pruned++;
  }
  const swept = sweep(worktreeRoot, log) + (cloneRoot ? sweep(cloneRoot, log) : 0);
  return {
    removed,
    summary: `${removed.length} old run folder${removed.length === 1 ? '' : 's'} removed · worktrees pruned in ${pruned} repo${pruned === 1 ? '' : 's'} · ${swept} discarded folder${swept === 1 ? '' : 's'} swept`,
  };
}
