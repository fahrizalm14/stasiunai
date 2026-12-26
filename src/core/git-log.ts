// Read-only commit history for the Git Graph tab. Uses the same guarded runGit helper as git.ts.

import type { Platform } from '../platform/contract.js';
import { gitError, resolveCwd, runGit } from './git.js';

export const GRAPH_LIMIT = 150;
export const MAX_DETAIL_FILES = 300;

const FIELD = '\x1f';
const RECORD = '\x1e';
const LOG_FORMAT = `%H${FIELD}%P${FIELD}%D${FIELD}%an${FIELD}%aI${FIELD}%s${RECORD}`;

export interface GraphCommit {
  hash: string;
  short: string;
  parents: string[];
  refs: string[];
  author: string;
  date: string;
  subject: string;
}

export interface CommitFile {
  status: string;
  path: string;
  origPath?: string;
}

export interface CommitDetail extends GraphCommit {
  message: string;
  files: CommitFile[];
  filesTruncated: boolean;
}

export interface GraphLogOptions {
  limit?: number;
}

export interface GraphLogResult {
  repo: boolean;
  commits: GraphCommit[];
  truncated: boolean;
}

/** Split a `%D` decoration string ("HEAD -> main, origin/main, tag: v1") into refs. */
function parseRefs(decoration: string | undefined): string[] {
  return decoration ? decoration.split(', ').map(ref => ref.trim()).filter(Boolean) : [];
}

/** Split a space-separated parent list into hashes. */
function parseParents(parents: string | undefined): string[] {
  return parents ? parents.split(' ').filter(Boolean) : [];
}

/**
 * Parse `git log --format=LOG_FORMAT` output. Records that do not have all fields are skipped.
 */
export function parseGraphLog(stdout: string): GraphCommit[] {
  const commits: GraphCommit[] = [];
  for (const record of stdout.split(RECORD)) {
    const text = record.replace(/^\n+/, '');
    if (!text) continue;
    const [hash, parents, decoration, author, date, subject] = text.split(FIELD);
    if (!/^[0-9a-f]{7,64}$/i.test(hash || '')) continue;
    commits.push({
      hash,
      short: hash.slice(0, 7),
      parents: parseParents(parents),
      refs: parseRefs(decoration),
      author: author || '',
      date: date || '',
      subject: subject || '',
    });
  }
  return commits;
}

/**
 * Load the newest commits across all refs, in topological order.
 * `repo: false` means the folder is not a Git repository; `commits: []` means the repo has no commits yet.
 */
export async function graphLog(
  platform: Platform,
  cwd: string,
  { limit = GRAPH_LIMIT }: GraphLogOptions = {},
): Promise<GraphLogResult> {
  const absCwd = await resolveCwd(platform, cwd);
  const res = await runGit(platform, absCwd, [
    // Only the refs a user works with. `--all` also reads refs/original (left by history rewrites) and stashes.
    '--no-optional-locks', 'log', '--branches', '--remotes', '--tags', 'HEAD', '--topo-order', `-n${limit + 1}`, `--format=${LOG_FORMAT}`,
  ]);
  if (res.code !== 0) {
    const stderr = res.stderr || '';
    if (/not a git repository/i.test(stderr)) return { repo: false, commits: [], truncated: false };
    if (/does not have any commits/i.test(stderr)) return { repo: true, commits: [], truncated: false };
    throw gitError(res, 'log');
  }
  const all = parseGraphLog(res.stdout || '');
  return { repo: true, commits: all.slice(0, limit), truncated: all.length > limit };
}

/**
 * Parse `git diff --name-status -z` output (renames and copies carry two paths).
 */
export function parseNameStatusZ(stdout: string): CommitFile[] {
  const tokens = stdout.split('\0');
  const files: CommitFile[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const code = tokens[i];
    if (!code) continue;
    const letter = code[0];
    if (letter === 'R' || letter === 'C') {
      const origPath = tokens[++i];
      const path = tokens[++i];
      if (path) files.push({ status: letter, path, origPath });
      continue;
    }
    const path = tokens[++i];
    if (path) files.push({ status: letter, path });
  }
  return files;
}

/**
 * Full message, metadata, and changed files for one commit. Merge commits compare with their first parent.
 */
export async function commitDetail(platform: Platform, cwd: string, hash: string): Promise<CommitDetail> {
  if (!/^[0-9a-f]{7,64}$/i.test(hash || '')) throw new Error('Hash commit tidak valid.');
  const absCwd = await resolveCwd(platform, cwd);
  const meta = await runGit(platform, absCwd, [
    '--no-optional-locks', 'show', '-s', '--no-ext-diff', `--format=%H${FIELD}%P${FIELD}%D${FIELD}%an${FIELD}%aI${FIELD}%B`, hash, '--',
  ]);
  if (meta.code !== 0) throw gitError(meta, 'show');
  const [full, parents, decoration, author, date, ...bodyParts] = (meta.stdout || '').replace(/\n+$/, '').split(FIELD);
  const message = bodyParts.join(FIELD).trim();
  const parentList = parseParents(parents);

  const diffArgs = parentList.length
    ? ['diff', '--name-status', '-z', '--no-ext-diff', '-M', parentList[0], full, '--']
    : ['diff-tree', '--root', '--no-commit-id', '--name-status', '-z', '-r', '-M', full, '--'];
  const files = await runGit(platform, absCwd, ['--no-optional-locks', ...diffArgs]);
  if (files.code !== 0) throw gitError(files, 'diff');
  const list = parseNameStatusZ(files.stdout || '');

  return {
    hash: full,
    short: full.slice(0, 7),
    parents: parentList,
    refs: parseRefs(decoration),
    author: author || '',
    date: date || '',
    subject: message.split('\n')[0] || '',
    message,
    files: list.slice(0, MAX_DETAIL_FILES),
    filesTruncated: list.length > MAX_DETAIL_FILES,
  };
}
