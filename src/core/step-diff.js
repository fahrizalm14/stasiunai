// Fills in diffs for file steps whose CLI reports only the path (Codex, agy).
// The diff is read from Git, so it shows the file's change against HEAD, not the single tool call.

import { diff as gitDiff, status as gitStatus, validateRelPath } from './git.js';
import { realPath } from './scoped-files.js';
import { sanitizeStepInfo } from './step-info.js';

/** @typedef {import('../platform/contract.js').Platform} Platform */
/** @typedef {import('./step-info.js').StepInfo} StepInfo */

const MAX_FILES = 10;
const EDIT_OPS = new Set(['edit', 'create']);
const CREDENTIAL_PATH = /(?:^|\/)(?:\.env(?:[./]|$)|(?:auth|oauth_creds)\.json$)/i;

/**
 * Convert the structured lines from git.diff into the info.diff format ('+', '-', ' ', '@').
 * @param {{type: string, text: string}[]} lines
 * @returns {{added: number, removed: number, diff: string[]}}
 */
function toStepDiff(lines) {
  const diff = [];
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
 * @param {string} cwd
 * @param {string} path
 */
function relativeTo(cwd, path) {
  const root = cwd.replace(/\/+$/, '');
  if (!path || path.includes('\0')) return '';
  if (!path.startsWith('/')) return /(^|\/)\.\.(\/|$)/.test(path) ? '' : path;
  return root && path.startsWith(`${root}/`) ? path.slice(root.length + 1) : '';
}

/**
 * Whether a file step still needs a Git diff: it changes a file and its CLI gave no diff lines.
 * @param {StepInfo | undefined} info
 */
export function needsGitDiff(info) {
  if (!info || info.diff?.length) return false;
  return Boolean(info.files?.length || (EDIT_OPS.has(info.op) && info.path));
}

/**
 * Diff info for the files a step touched. Returns undefined when Git cannot read them
 * (not a repository, path outside the workspace, or no change).
 * @param {Platform} platform
 * @param {string} cwd
 * @param {StepInfo} info
 * @returns {Promise<StepInfo | undefined>}
 */
export async function fileStepDiff(platform, cwd, info) {
  const listed = info.files ?? (info.path ? [{ path: info.path, op: info.op }] : []);
  const files = listed.filter(file => EDIT_OPS.has(file.op)).slice(0, MAX_FILES);
  if (!files.length) return undefined;
  const workspace = await gitStatus(platform, cwd);
  if (!workspace.repo) return undefined;
  const changed = new Map(workspace.files.map(file => /** @type {[string, string]} */ ([file.path, file.kind])));
  const pieces = [];
  /** @type {Map<string, {added: number, removed: number}>} */
  const counts = new Map();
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
