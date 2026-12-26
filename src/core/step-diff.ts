// Fills in diffs for file steps whose CLI reports only the path (Codex, agy).
// The diff is read from Git, so it shows the file's change against HEAD, not the single tool call.

import type { Platform } from '../platform/contract.js';
import { diff as gitDiff, status as gitStatus, validateRelPath } from './git.js';
import { realPath } from './scoped-files.js';
import { sanitizeStepInfo, type StepInfo } from './step-info.js';

const MAX_FILES = 10;
const EDIT_OPS: ReadonlySet<string> = new Set(['edit', 'create']);
const CREDENTIAL_PATH = /(?:^|\/)(?:\.env(?:[./]|$)|(?:auth|oauth_creds)\.json$)/i;

/** A diff piece for one file, in the info.diff format. */
interface StepDiffPiece {
  added: number;
  removed: number;
  diff: string[];
}

/**
 * Convert the structured lines from git.diff into the info.diff format ('+', '-', ' ', '@').
 */
function toStepDiff(lines: { type: string, text: string }[]): StepDiffPiece {
  const diff: string[] = [];
  let added = 0;
  let removed = 0;
  for (const line of lines) {
    if (line.type === 'hunk') diff.push(line.text);
    else if (line.type === 'add') { added += 1; diff.push(`+${line.text}`); }
    else if (line.type === 'del') { removed += 1; diff.push(`-${line.text}`); }
    else if (line.type === 'context') diff.push(` ${line.text}`);
  }
  return { added, removed, diff };
}

/**
 * Repo-relative path for a file inside cwd, or '' when the path is outside it.
 */
function relativeTo(cwd: string, path: string): string {
  const root = cwd.replace(/\/+$/, '');
  if (!path || path.includes('\0')) return '';
  if (!path.startsWith('/')) return /(^|\/)\.\.(\/|$)/.test(path) ? '' : path;
  return root && path.startsWith(`${root}/`) ? path.slice(root.length + 1) : '';
}

/**
 * Whether a file step still needs a Git diff: it changes a file and its CLI gave no diff lines.
 */
export function needsGitDiff(info: StepInfo | undefined): boolean {
  if (!info || info.diff?.length) return false;
  return Boolean(info.files?.length || (EDIT_OPS.has(info.op) && info.path));
}

/**
 * Diff info for the files a step touched. Returns undefined when Git cannot read them
 * (not a repository, path outside the workspace, or no change).
 */
export async function fileStepDiff(platform: Platform, cwd: string, info: StepInfo): Promise<StepInfo | undefined> {
  const listed: { path: string, op: string }[] = info.files
    ?? (info.path ? [{ path: info.path, op: info.op }] : []);
  const files = listed.filter(file => EDIT_OPS.has(file.op)).slice(0, MAX_FILES);
  if (!files.length) return undefined;
  const workspace = await gitStatus(platform, cwd);
  if (!workspace.repo) return undefined;
  const changed = new Map<string, string>(workspace.files.map<[string, string]>(file => [file.path, file.kind]));
  const pieces: StepDiffPiece[] = [];
  const counts = new Map<string, { added: number, removed: number }>();
  for (const file of files) {
    const relPath = relativeTo(cwd, file.path);
    const kind = changed.get(relPath);
    if (!kind || CREDENTIAL_PATH.test(relPath)) continue;
    try {
      validateRelPath(relPath);
      const untracked = kind === 'untracked';
      if (untracked || !workspace.hasHead) {
        const root = await realPath(platform, cwd);
        const expected = `${root === '/' ? '' : root}/${relPath}`;
        if (await realPath(platform, expected, { file: true }) !== expected) continue;
      }
      const result = await gitDiff(platform, cwd, relPath, { untracked });
      const piece = toStepDiff(result.lines ?? []);
      if (piece.diff.length) {
        pieces.push(piece);
        counts.set(file.path, { added: piece.added, removed: piece.removed });
      }
    } catch {
      // Not a repository or unreadable file: keep the step without a diff.
    }
  }
  if (!pieces.length) return undefined;
  const added = pieces.reduce((sum, piece) => sum + piece.added, 0);
  const removed = pieces.reduce((sum, piece) => sum + piece.removed, 0);
  const diff = pieces.flatMap((piece, index) => (index ? ['@…', ...piece.diff] : piece.diff));
  const withCounts = info.files?.map(file => (counts.has(file.path) ? { ...file, ...counts.get(file.path) } : file));
  return sanitizeStepInfo({ ...info, ...(withCounts ? { files: withCounts } : {}), added, removed, diff });
}
