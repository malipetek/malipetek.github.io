/*
 * Removing a folder that something may still be writing into (an Xcode build
 * or indexer left over from the last run, a watcher, a language server) makes
 * a plain recursive delete fail with ENOTEMPTY or EBUSY. That must never fail
 * a run. So the folder is first renamed aside, which is atomic and frees its
 * name at once, and the copy aside is deleted in the background; whatever a
 * late writer adds there is swept on a later call.
 */
import { existsSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

const TRASH = '.discarded-';

/** Free `dir`'s name now; delete its contents without blocking or throwing. */
export function discardDir(dir, log = () => {}) {
  if (!existsSync(dir)) return;
  const parent = dirname(dir);
  const aside = join(parent, `${TRASH}${basename(dir)}-${process.pid}-${Date.now()}`);
  try {
    renameSync(dir, aside);
  } catch (error) {
    // Rename failed (another device, permissions): delete in place, retrying.
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    return;
  }
  sweep(parent, log);
}

/** Delete everything discarded under `parent` earlier, in the background. Returns how many. */
export function sweep(parent, log = () => {}) {
  let names = [];
  try { names = readdirSync(parent).filter((n) => n.startsWith(TRASH)); } catch { return 0; }
  for (const name of names) {
    rm(join(parent, name), { recursive: true, force: true, maxRetries: 5, retryDelay: 500 })
      .catch((error) => log(`could not delete ${name} yet (${error.code ?? error.message}); retried later`));
  }
  return names.length;
}
