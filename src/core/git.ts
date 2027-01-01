// Git workspace operations over Platform.proc.run (no shell, strict path validation, never pushes).

import type { ExecResult, Platform } from '../platform/contract.js';
import { batchPaths } from './path-batches.js';
import { decodeFileText, isInsidePath, normalizeAbsolutePath, readBoundedFile, realPath } from './scoped-files.js';

export const GIT_BIN = '/usr/bin/git';
export const GIT_OPTIONS = ['--literal-pathspecs', '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null'];
export const GIT_TIMEOUT_MS = 15_000;
export const NO_HEAD_DISCARD = 'Belum ada commit; batalkan tidak tersedia';
export const MAX_UNTRACKED_BYTES = 256 * 1024;
const LARGE_COMMIT_TIMEOUT_MS = 120_000;

export type GitFileKind = 'modified' | 'added' | 'deleted' | 'untracked' | 'renamed';

export interface GitStatusEntry {
  path: string;
  x: string;
  y: string;
  kind: GitFileKind;
  origPath?: string;
}

export interface DiffLine {
  type: 'meta' | 'hunk' | 'add' | 'del' | 'context';
  oldLine: number | null;
  newLine: number | null;
  text: string;
}

/** Result of `status`: outside a repository only `repo: false` is set. */
export type GitStatusResult =
  | { repo: false, files: GitStatusEntry[], hasHead: false }
  | { repo: true, files: GitStatusEntry[], hasHead: boolean, root: string, prefix: string };

export interface DiffResult {
  raw: string;
  lines: DiffLine[];
  untracked: boolean;
  truncated: boolean;
  binary?: boolean;
}

export interface DiffOptions {
  untracked?: boolean;
  index?: 'staged' | 'unstaged';
  origPath?: string;
  /** Commit to compare against; the default compares against HEAD. */
  base?: string;
}

export interface DiscardOptions {
  untracked?: boolean;
}

/**
 * Validate a repository-relative path so it cannot escape cwd or be parsed as a git flag.
 */
export function validateRelPath(relPath: string): string {
  if (typeof relPath !== 'string' || !relPath.length) {
    throw new Error('Path file tidak boleh kosong.');
  }
  if (/[\0\r\n]/.test(relPath)) {
    throw new Error('Path file mengandung karakter tidak valid.');
  }
  if (relPath.startsWith('/') || relPath.startsWith('~')) {
    throw new Error(`Path harus relatif terhadap folder kerja: ${relPath}`);
  }
  if (relPath.startsWith('-')) {
    throw new Error(`Path tidak boleh diawali tanda hubung: ${relPath}`);
  }
  if (relPath.includes('\\')) {
    throw new Error(`Path mengandung pemisah tidak valid: ${relPath}`);
  }
  const segments = relPath.split('/');
  if (segments.some((seg) => !seg || seg === '..' || seg === '.')) {
    throw new Error(`Path tidak boleh mengandung segmen relatif: ${relPath}`);
  }
  return relPath;
}

/**
 * Resolve a conversation cwd (supporting '~') to an absolute path.
 */
export async function resolveCwd(platform: Platform, cwd: string): Promise<string> {
  const home = !cwd || cwd === '~' || cwd.startsWith('~/') ? await platform.fs.home() : '';
  const absPath = normalizeAbsolutePath(!cwd || cwd === '~' ? home : home ? `${home}/${cwd.slice(2)}` : cwd);
  if (!absPath) throw new Error('Folder kerja harus berupa path absolut.');
  return absPath;
}

/**
 * Map git porcelain v1 XY status characters to a normalized kind.
 */
function classifyStatus(x: string, y: string): GitFileKind {
  if (x === '?' && y === '?') return 'untracked';
  if (x === 'R' || y === 'R') return 'renamed';
  if (x === 'D' || y === 'D') return 'deleted';
  if (x === 'A' || y === 'A') return 'added';
  return 'modified';
}

/**
 * Parse `git status --porcelain=v1 -z` output (handles renames and spaces in filenames).
 */
export function parsePorcelainZ(stdout: string): GitStatusEntry[] {
  if (!stdout) return [];
  const tokens = stdout.split('\0');
  const files: GitStatusEntry[] = [];
  let i = 0;

  while (i < tokens.length) {
    const entry = tokens[i++];
    if (!entry || entry.length < 4) continue;
    const x = entry[0];
    const y = entry[1];
    const path = entry.slice(3);
    if (!path) continue;

    let origPath: string | undefined;
    if (x === 'R' || y === 'R' || x === 'C' || y === 'C') {
      origPath = tokens[i++];
    }

    const kind = classifyStatus(x, y);
    files.push(origPath ? { path, x, y, kind, origPath } : { path, x, y, kind });
  }
  return files;
}

/**
 * Parse unified diff text into structured lines with old/new line numbers.
 */
export function parseDiffLines(diffText: string): DiffLine[] {
  if (!diffText) return [];
  const rawLines = diffText.replace(/\r\n?/g, '\n').split('\n');
  if (rawLines.length && rawLines[rawLines.length - 1] === '') rawLines.pop();

  const out: DiffLine[] = [];
  let oldNum = 0;
  let newNum = 0;
  let inHunk = false;

  for (const line of rawLines) {
    if (line.startsWith('@@')) {
      const m = line.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
      if (m) {
        oldNum = Number(m[1]);
        newNum = Number(m[2]);
        inHunk = true;
      }
      out.push({ type: 'hunk', oldLine: null, newLine: null, text: line });
      continue;
    }

    if (!inHunk) {
      out.push({ type: 'meta', oldLine: null, newLine: null, text: line });
      continue;
    }

    if (line.startsWith('+')) {
      out.push({ type: 'add', oldLine: null, newLine: newNum++, text: line.slice(1) });
    } else if (line.startsWith('-')) {
      out.push({ type: 'del', oldLine: oldNum++, newLine: null, text: line.slice(1) });
    } else if (line.startsWith('\\')) {
      out.push({ type: 'meta', oldLine: null, newLine: null, text: line });
    } else {
      out.push({
        type: 'context',
        oldLine: oldNum++,
        newLine: newNum++,
        text: line.startsWith(' ') ? line.slice(1) : line,
      });
    }
  }
  return out;
}

export function runGit(
  platform: Platform,
  cwd: string,
  args: string[],
  input?: string,
  timeout: number = GIT_TIMEOUT_MS,
): Promise<ExecResult> {
  const opts: { cwd: string, input?: string, timeout: number } = { cwd, timeout };
  if (input !== undefined) opts.input = input;
  return platform.proc.run(GIT_BIN, [...GIT_OPTIONS, ...args], opts);
}

export function gitError(result: Pick<ExecResult, 'stderr' | 'code'>, command: string): Error {
  return new Error((result.stderr || '').trim() || `git ${command} gagal (kode ${result.code}).`);
}

export async function hasHead(platform: Platform, cwd: string): Promise<boolean> {
  const result = await runGit(platform, cwd, ['rev-parse', '--verify', '--quiet', 'HEAD']);
  if (result.code === 0) return true;
  if (result.code === 1 && !result.stderr?.trim()) return false;
  throw gitError(result, 'rev-parse');
}

/** Read git working tree status for a folder. */
export async function status(platform: Platform, cwd: string, { wholeRepo = false } = {}): Promise<GitStatusResult> {
  const absCwd = await resolveCwd(platform, cwd);
  const res = await runGit(platform, absCwd, [
    '--no-optional-locks', 'status', '--porcelain=v1', '-z', '--untracked-files=all', ...(wholeRepo ? [] : ['--', '.']),
  ]);
  if (res.code !== 0) {
    if (/not a git repository/i.test(res.stderr || '')) return { repo: false, files: [], hasHead: false };
    throw gitError(res, 'status');
  }
  if (res.truncated) throw new Error('Daftar perubahan Git terlalu panjang.');
  const prefix = await runGit(platform, absCwd, ['rev-parse', '--show-prefix']);
  if (prefix.code !== 0) throw gitError(prefix, 'rev-parse');
  const base = wholeRepo ? '' : prefix.stdout.replace(/\r?\n$/, '');
  const files = parsePorcelainZ(res.stdout || '')
    .filter(file => file.path.startsWith(base))
    .map(file => ({ ...file, path: file.path.slice(base.length) }));
  // `root` and `prefix` let callers map a file back to its absolute path (prefix is cwd inside the repo).
  const top = await runGit(platform, absCwd, ['rev-parse', '--show-toplevel']);
  if (top.code !== 0) throw gitError(top, 'rev-parse');
  return {
    repo: true, files, hasHead: await hasHead(platform, absCwd),
    root: top.stdout.replace(/\r?\n$/, ''), prefix: base,
  };
}

export function indexEntries(files: GitStatusEntry[], group: 'staged' | 'unstaged'): GitStatusEntry[] {
  return files.flatMap(file => {
    const staged = group === 'staged';
    const code = staged ? file.x : file.y;
    if (code === ' ' || (staged && (code === '?' || code === '!'))) return [];
    const { origPath, ...entry } = file;
    return [{
      ...entry,
      kind: classifyStatus(code, code),
      ...((code === 'R' || code === 'C') && origPath ? { origPath } : {}),
    }];
  });
}

/**
 * Changes since a base commit: committed and uncommitted tracked files under `cwd`, as the Changes panel
 * lists them. Paths are relative to `cwd`. Untracked files are not part of a commit comparison.
 */
export async function branchChanges(platform: Platform, cwd: string, base: string): Promise<GitStatusEntry[]> {
  if (!/^[0-9a-f]{7,64}$/i.test(base)) throw new Error('Commit dasar chat tidak valid.');
  const absCwd = await resolveCwd(platform, cwd);
  const res = await runGit(platform, absCwd, ['diff', '--relative', '--no-ext-diff', '--name-status', '-z', base, '--', '.']);
  if (res.code !== 0) throw gitError(res, 'diff');
  if (res.truncated) throw new Error('Daftar perubahan sejak commit dasar terlalu panjang.');
  const tokens = (res.stdout || '').split('\0');
  const files: GitStatusEntry[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const code = tokens[i];
    if (!code) continue;
    const letter = code[0];
    if (letter === 'R' || letter === 'C') {
      const origPath = tokens[++i];
      const path = tokens[++i];
      if (path) files.push({ path, x: letter, y: ' ', kind: 'renamed', origPath });
      continue;
    }
    const path = tokens[++i];
    if (!path) continue;
    const kind: GitFileKind = letter === 'A' ? 'added' : letter === 'D' ? 'deleted' : 'modified';
    files.push({ path, x: letter, y: ' ', kind });
  }
  return files;
}

async function workspaceFile(
  platform: Platform,
  cwd: string,
  relPath: string,
  { forTrash = false }: { forTrash?: boolean } = {},
): Promise<string> {
  const root = await realPath(platform, cwd);
  const expected = `${root === '/' ? '' : root}/${relPath}`;
  const actual = await realPath(platform, expected);
  if (!isInsidePath(root, actual) || (forTrash && actual !== expected)) {
    throw new Error('Path file tidak aman untuk folder kerja ini.');
  }
  return actual;
}

async function addedFileDiff(platform: Platform, cwd: string, relPath: string): Promise<DiffResult> {
  const path = await workspaceFile(platform, cwd, relPath);
  const { base64, truncated } = await readBoundedFile(platform, path, MAX_UNTRACKED_BYTES, { clip: true });
  // Git's own heuristic: a NUL byte in the first 8 KB marks a binary file. Its bytes are not text to preview.
  if (atob(base64.slice(0, 11008)).includes('\0')) return { raw: '', lines: [], untracked: true, truncated, binary: true };
  const content = decodeFileText(base64).replace(/\r\n?/g, '\n');
  const rawLines = content ? content.split('\n') : [];
  if (rawLines.at(-1) === '') rawLines.pop();
  const lines = rawLines.map((text, idx): DiffLine => ({
    type: 'add', oldLine: null, newLine: idx + 1, text,
  }));
  return { raw: rawLines.map(line => `+${line}`).join('\n'), lines, untracked: true, truncated };
}

/** Get diff lines for a tracked or untracked file. */
export async function diff(platform: Platform, cwd: string, relPath: string, opts: DiffOptions = {}): Promise<DiffResult> {
  validateRelPath(relPath);
  const absCwd = await resolveCwd(platform, cwd);
  if (opts.untracked || (!opts.index && !await hasHead(platform, absCwd))) {
    return addedFileDiff(platform, absCwd, relPath);
  }
  // `base` compares against a chat's starting commit; the default compares against HEAD.
  const against = opts.base ? String(opts.base) : 'HEAD';
  if (against !== 'HEAD' && !/^[0-9a-f]{7,64}$/i.test(against)) throw new Error('Commit dasar chat tidak valid.');
  const comparison = opts.index === 'staged' ? ['--cached'] : opts.index === 'unstaged' ? [] : [against];
  const paths = opts.origPath ? [validateRelPath(opts.origPath), relPath] : [relPath];
  const res = await runGit(platform, absCwd, [
    'diff', '--no-ext-diff', '--no-textconv', ...comparison, '--', ...paths,
  ]);
  if (res.code !== 0) throw gitError(res, 'diff');
  const raw = res.stdout || '';
  // git prints this line instead of content for binary files, so there is nothing to preview.
  if (/^Binary files .* differ$/m.test(raw)) return { raw: '', lines: [], untracked: false, truncated: false, binary: true };
  return { raw, lines: parseDiffLines(raw), untracked: false, truncated: Boolean(res.truncated) };
}

/** Update the Git index in one command, leaving the worktree intact when unstaging. */
export async function updateIndex(
  platform: Platform, cwd: string, files: GitStatusEntry[], action: 'stage' | 'unstage',
): Promise<void> {
  const paths = [...new Set(files.flatMap(file => file.origPath ? [file.origPath, file.path] : [file.path]))].map(validateRelPath);
  if (!paths.length) return;
  const absCwd = await resolveCwd(platform, cwd);
  const args = action === 'stage' ? ['add', '-A'] : await hasHead(platform, absCwd)
    ? ['restore', '--staged', '--source=HEAD']
    : ['rm', '--cached', '-f', '--ignore-unmatch'];
  const result = batchPaths(paths).length > 1
    ? await runGit(platform, absCwd, [...args, '--pathspec-from-file=-', '--pathspec-file-nul'],
      paths.map(path => `${path}\0`).join(''), LARGE_COMMIT_TIMEOUT_MS)
    : await runGit(platform, absCwd, [...args, '--', ...paths], undefined, LARGE_COMMIT_TIMEOUT_MS);
  if (result.code !== 0) throw gitError(result, args[0]);
}

export async function commitIndex(platform: Platform, cwd: string, message: string): Promise<void> {
  const clean = message.trim();
  if (!clean || clean.includes('\0')) throw new Error('Pesan commit tidak boleh kosong.');
  const absCwd = await resolveCwd(platform, cwd);
  const result = await runGit(platform, absCwd, ['commit', '--no-gpg-sign', '-m', clean], undefined, LARGE_COMMIT_TIMEOUT_MS);
  if (result.code !== 0) throw new Error(result.stderr.trim() || result.stdout.trim() || gitError(result, 'commit').message);
}

/** Restore a tracked file from HEAD or move a still-untracked file to Trash. */
export async function discard(
  platform: Platform,
  cwd: string,
  relPath: string,
  opts: DiscardOptions = {},
): Promise<{ trashed: boolean, path: string }> {
  validateRelPath(relPath);
  const absCwd = await resolveCwd(platform, cwd);
  if (opts.untracked) {
    await workspaceFile(platform, absCwd, relPath, { forTrash: true });
    const res = await runGit(platform, absCwd, ['ls-files', '--others', '--exclude-standard', '-z', '--', relPath]);
    if (res.code !== 0) throw gitError(res, 'ls-files');
    if (res.truncated || res.stdout !== `${relPath}\0`) {
      throw new Error('File ini sudah berubah status. Segarkan daftar perubahan.');
    }
    await platform.fs.trash(await workspaceFile(platform, absCwd, relPath, { forTrash: true }));
    return { trashed: true, path: relPath };
  }
  if (!await hasHead(platform, absCwd)) throw new Error(NO_HEAD_DISCARD);
  const res = await runGit(platform, absCwd, ['restore', '--source=HEAD', '--staged', '--worktree', '--', relPath]);
  if (res.code !== 0) throw gitError(res, 'restore');
  return { trashed: false, path: relPath };
}

export interface CommitOptions {
  /** Paths to stage with `git add`. Defaults to `paths`; pass `[]` to skip `git add` (e.g. staged deletions). */
  addPaths?: string[];
  /** Previous paths of renamed entries that must be passed to `git commit` without calling `git add`. */
  origPaths?: string[];
}

/**
 * Stage and commit selected paths locally. Never pushes or touches remotes.
 */
export async function commit(
  platform: Platform,
  cwd: string,
  message: string,
  paths: string[],
  opts: CommitOptions = {},
): Promise<{ stdout: string, stderr: string }> {
  const cleanMessage = typeof message === 'string' ? message.trim() : '';
  if (!cleanMessage || cleanMessage.includes('\0')) {
    throw new Error('Pesan commit tidak boleh kosong.');
  }
  if (!Array.isArray(paths) || paths.length === 0) {
    throw new Error('Tidak ada file untuk di-commit.');
  }
  const validated = paths.map((p) => validateRelPath(p));
  const validatedAdd = [...new Set((opts.addPaths ?? paths).map((p) => validateRelPath(p)))];
  const validatedOrig = (opts.origPaths ?? []).map((p) => validateRelPath(p));
  const commitPaths = [...new Set([...validated, ...validatedOrig])];
  const absCwd = await resolveCwd(platform, cwd);

  // Thousands of paths would overflow the argument list, so large selections go through stdin.
  const runPaths = (args: string[], targetPaths: string[]) => (batchPaths(targetPaths).length > 1
    ? runGit(platform, absCwd, [...args, '--pathspec-from-file=-', '--pathspec-file-nul'],
      targetPaths.map(path => `${path}\0`).join(''), LARGE_COMMIT_TIMEOUT_MS)
    : runGit(platform, absCwd, [...args, '--', ...targetPaths]));

  if (validatedAdd.length > 0) {
    const addRes = await runPaths(['add'], validatedAdd);
    if (addRes.code !== 0) {
      throw new Error((addRes.stderr || '').trim() || `git add gagal (kode ${addRes.code}).`);
    }
  }

  const commitRes = await runPaths(['commit', '--no-gpg-sign', '-m', cleanMessage], commitPaths);
  if (commitRes.code !== 0) {
    throw new Error(
      (commitRes.stderr || commitRes.stdout || '').trim() || `git commit gagal (kode ${commitRes.code}).`,
    );
  }
  return { stdout: commitRes.stdout || '', stderr: commitRes.stderr || '' };
}
