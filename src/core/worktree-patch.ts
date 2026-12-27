// Moves changes between a project and its worktree as a patch file. Git writes the file itself, so bytes
// that are not UTF-8 survive, and the format is pinned so the user's Git settings cannot change it.

import type { ExecResult, Platform } from '../platform/contract.js';
import { runGit } from './git.js';

const PATCH_DIR = '.stasiunai/tmp';
const DIFF_ARGS = [
  'diff', '--binary', '--no-ext-diff', '--no-textconv', '--no-color', '--src-prefix=a/', '--dst-prefix=b/',
];

/** Result of the diff; `file` is null when Git failed or there is nothing to apply. */
export interface WorktreePatch {
  diff: ExecResult;
  file: string | null;
}

/**
 * Write the changes of `cwd` against a commit to a temporary patch file, hand it to `use`,
 * and delete it afterwards. The patch holds user data: never print it or put it in an error.
 */
export async function withWorktreePatch<T>(
  platform: Platform,
  { cwd, commit }: { cwd: string; commit: string },
  use: (patch: WorktreePatch) => Promise<T>,
): Promise<T> {
  const dir = `${await platform.fs.home()}/${PATCH_DIR}`;
  await platform.fs.mkdirp(dir);
  const file = `${dir}/${crypto.randomUUID()}.patch`;
  try {
    const diff = await runGit(platform, cwd, [...DIFF_ARGS, `--output=${file}`, commit, '--']);
    // `git apply` rejects an empty patch.
    const filled = diff.code === 0 && (await platform.proc.run('/bin/test', ['-s', file], { cwd: dir })).code === 0;
    return await use({ diff, file: filled ? file : null });
  } finally {
    await platform.proc.run('/bin/rm', ['-f', '--', file], { cwd: dir }).catch(() => {});
  }
}
