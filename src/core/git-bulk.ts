// Bulk discard: tracked files share git commands, new files still go to the Trash one by one.
// Stopping or failing leaves every unprocessed file unchanged.

import type { Platform } from '../platform/contract.js';
import { discard, gitError, hasHead, NO_HEAD_DISCARD, resolveCwd, runGit, validateRelPath } from './git.js';
import { batchPaths } from './path-batches.js';

const BULK_TIMEOUT_MS = 60_000;

export interface DiscardItem {
  path: string;
  untracked: boolean;
}

export interface DiscardFailure {
  path: string;
  message: string;
}

export interface DiscardSummary {
  total: number;
  done: number;
  failed: DiscardFailure[];
  /** True when the user stopped before every file was processed. */
  stopped: boolean;
}

export interface DiscardManyOptions {
  onProgress?: (processed: number, total: number) => void;
  shouldStop?: () => boolean;
}

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

export async function discardMany(
  platform: Platform,
  cwd: string,
  items: DiscardItem[],
  { onProgress, shouldStop }: DiscardManyOptions = {},
): Promise<DiscardSummary> {
  const summary: DiscardSummary = { total: items.length, done: 0, failed: [], stopped: false };
  const report = () => onProgress?.(summary.done + summary.failed.length, summary.total);
  const fail = (path: string, err: unknown) => summary.failed.push({ path, message: errorText(err) });
  const stopRequested = () => (summary.stopped ||= shouldStop?.() === true);
  const absCwd = await resolveCwd(platform, cwd);

  const tracked: string[] = [];
  for (const item of items.filter(entry => !entry.untracked)) {
    try {
      tracked.push(validateRelPath(item.path));
    } catch (err) {
      fail(item.path, err);
    }
  }
  report();

  if (tracked.length && !await hasHead(platform, absCwd)) {
    for (const path of tracked.splice(0)) fail(path, new Error(NO_HEAD_DISCARD));
    report();
  }

  const restore = async (paths: string[]): Promise<void> => {
    const res = await runGit(platform, absCwd,
      ['restore', '--source=HEAD', '--staged', '--worktree', '--', ...paths], undefined, BULK_TIMEOUT_MS);
    if (res.code !== 0) throw gitError(res, 'restore');
  };
  const isClean = async (path: string): Promise<boolean> => {
    const res = await runGit(platform, absCwd, ['status', '--porcelain=v1', '-z', '--', path]);
    return res.code === 0 && !res.stdout;
  };

  for (const batch of batchPaths(tracked)) {
    if (stopRequested()) return summary;
    try {
      await restore(batch);
      summary.done += batch.length;
      report();
    } catch {
      // One bad path fails the whole command, so retry file by file to find out which ones.
      for (const path of batch) {
        if (stopRequested()) return summary;
        try {
          await restore([path]);
          summary.done++;
        } catch (err) {
          // The failed batch may already have restored this file.
          if (await isClean(path).catch(() => false)) summary.done++;
          else fail(path, err);
        }
        report();
      }
    }
  }

  for (const item of items.filter(entry => entry.untracked)) {
    if (stopRequested()) return summary;
    try {
      await discard(platform, absCwd, item.path, { untracked: true });
      summary.done++;
    } catch (err) {
      fail(item.path, err);
    }
    report();
  }
  return summary;
}
