// Bulk discard: tracked files share git commands, new files still go to the Trash one by one.
// Stopping or failing leaves every unprocessed file unchanged.

import type { Platform } from '../platform/contract.js';
import { discard, gitError, hasHead, NO_HEAD_DISCARD, resolveCwd, runGit, validateRelPath } from './git.js';
import { BATCH_MAX_BYTES, BATCH_MAX_PATHS, batchPaths } from './path-batches.js';

const BULK_TIMEOUT_MS = 60_000;

export interface DiscardItem {
  path: string;
  untracked: boolean;
  /** Previous path of a renamed entry so both old and new paths are restored together. */
  origPath?: string;
  /** True for entries staged as newly added (`x === 'A'`), which are unstaged then moved to Trash. */
  stagedAdded?: boolean;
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

interface TrackedGroup {
  itemPath: string;
  paths: string[];
}

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** Group tracked entries into batches without splitting a rename pair across batches. */
function batchGroups(groups: TrackedGroup[]): TrackedGroup[][] {
  const encoder = new TextEncoder();
  const batches: TrackedGroup[][] = [];
  let batch: TrackedGroup[] = [];
  let pathCount = 0;
  let bytes = 0;
  for (const group of groups) {
    const groupBytes = group.paths.reduce((sum, path) => sum + encoder.encode(path).length + 1, 0);
    if (batch.length && (pathCount + group.paths.length > BATCH_MAX_PATHS || bytes + groupBytes > BATCH_MAX_BYTES)) {
      batches.push(batch);
      batch = [];
      pathCount = 0;
      bytes = 0;
    }
    batch.push(group);
    pathCount += group.paths.length;
    bytes += groupBytes;
  }
  if (batch.length) batches.push(batch);
  return batches;
}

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

  const tracked: TrackedGroup[] = [];
  const stagedAdded: string[] = [];
  for (const item of items.filter(entry => !entry.untracked)) {
    try {
      const path = validateRelPath(item.path);
      if (item.stagedAdded) {
        stagedAdded.push(path);
      } else {
        const paths = item.origPath ? [path, validateRelPath(item.origPath)] : [path];
        tracked.push({ itemPath: path, paths: [...new Set(paths)] });
      }
    } catch (err) {
      fail(item.path, err);
    }
  }
  report();

  if ((tracked.length || stagedAdded.length) && !await hasHead(platform, absCwd)) {
    for (const group of tracked.splice(0)) fail(group.itemPath, new Error(NO_HEAD_DISCARD));
    for (const path of stagedAdded.splice(0)) fail(path, new Error(NO_HEAD_DISCARD));
    report();
  }

  const restore = async (paths: string[]): Promise<void> => {
    const res = await runGit(platform, absCwd,
      ['restore', '--source=HEAD', '--staged', '--worktree', '--', ...paths], undefined, BULK_TIMEOUT_MS);
    if (res.code !== 0) throw gitError(res, 'restore');
  };
  const unstage = async (paths: string[]): Promise<void> => {
    const res = await runGit(platform, absCwd,
      ['restore', '--staged', '--source=HEAD', '--', ...paths], undefined, BULK_TIMEOUT_MS);
    if (res.code !== 0) throw gitError(res, 'restore');
  };
  const isClean = async (paths: string[]): Promise<boolean> => {
    const res = await runGit(platform, absCwd, ['status', '--porcelain=v1', '-z', '--', ...paths]);
    return res.code === 0 && !res.stdout;
  };
  const isStaged = async (path: string): Promise<boolean> => {
    const res = await runGit(platform, absCwd, ['ls-files', '--stage', '-z', '--', path]);
    return res.code === 0 && Boolean(res.stdout);
  };

  for (const batch of batchGroups(tracked)) {
    if (stopRequested()) return summary;
    try {
      await restore(batch.flatMap(group => group.paths));
      summary.done += batch.length;
      report();
    } catch {
      // One bad path fails the whole command, so retry item by item to find out which ones.
      for (const group of batch) {
        if (stopRequested()) return summary;
        try {
          await restore(group.paths);
          summary.done++;
        } catch (err) {
          // The failed batch may already have restored this entry.
          if (await isClean(group.paths).catch(() => false)) summary.done++;
          else fail(group.itemPath, err);
        }
        report();
      }
    }
  }

  for (const batch of batchPaths(stagedAdded)) {
    if (stopRequested()) return summary;
    const ready: string[] = [];
    try {
      await unstage(batch);
      ready.push(...batch);
    } catch {
      for (const path of batch) {
        if (stopRequested()) return summary;
        try {
          await unstage([path]);
          ready.push(path);
        } catch (err) {
          // The failed batch may already have unstaged this file.
          if (!await isStaged(path).catch(() => true)) ready.push(path);
          else { fail(path, err); report(); }
        }
      }
    }
    for (const path of ready) {
      if (stopRequested()) return summary;
      try {
        // Staged additions deleted from the worktree (AD) are already clean once unstaged.
        if (await isClean([path])) summary.done++;
        else {
          await discard(platform, absCwd, path, { untracked: true });
          summary.done++;
        }
      } catch (err) {
        fail(path, err);
      }
      report();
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
