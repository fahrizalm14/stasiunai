// Git stats-free file preparation for new worktrees: copy ignored files listed in .worktreeinclude
// and optionally carry uncommitted changes. Credentials are copied by the platform, never read or printed.

import { runGit } from './git.js';

/** @typedef {import('../platform/contract.js').Platform} Platform */
/** @typedef {import('./worktree.js').Worktree} Worktree */

/**
 * Parse a gitignore-style .worktreeinclude file into ordered patterns.
 * @param {string} text
 * @returns {{pattern: string, negated: boolean, directory: boolean, anchored: boolean}[]}
 */
export function parseIncludePatterns(text) {
  /** @type {{pattern: string, negated: boolean, directory: boolean, anchored: boolean}[]} */
  const patterns = [];
  for (const raw of String(text ?? '').split(/\r?\n/)) {
    let line = raw.replace(/(?<!\\)[ \t]+$/, '');
    if (!line.trim() || line.startsWith('#')) continue;
    let negated = false;
    if (line.startsWith('!')) {
      negated = true;
      line = line.slice(1);
    } else if (line.startsWith('\\#') || line.startsWith('\\!')) {
      line = line.slice(1);
    }
    if (!line) continue;
    const directory = line.endsWith('/');
    if (directory) line = line.replace(/\/+$/, '');
    const anchored = line.startsWith('/') || line.includes('/');
    line = line.replace(/^\/+/, '');
    if (!line) continue;
    patterns.push({ pattern: line, negated, directory, anchored });
  }
  return patterns;
}

/**
 * Convert a gitignore-style glob into a regular expression source (without anchors).
 * @param {string} pattern
 * @returns {string}
 */
function globToRegex(pattern) {
  let out = '';
  for (let i = 0; i < pattern.length; i += 1) {
    const char = pattern[i];
    if (char === '*') {
      if (pattern[i + 1] === '*') {
        if (pattern[i + 2] === '/') {
          out += '(?:.*/)?';
          i += 2;
        } else {
          out += '.*';
          i += 1;
        }
      } else {
        out += '[^/]*';
      }
    } else if (char === '?') {
      out += '[^/]';
    } else if (char === '[') {
      const end = pattern.indexOf(']', i + 1);
      if (end === -1) {
        out += '\\[';
      } else {
        let cls = pattern.slice(i + 1, end);
        if (cls.startsWith('!')) cls = `^${cls.slice(1)}`;
        out += `[${cls.replace(/\\/g, '\\\\')}]`;
        i = end;
      }
    } else if (char === '\\' && i + 1 < pattern.length) {
      out += pattern[++i].replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    } else {
      out += char.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    }
  }
  return out;
}

/**
 * @param {{pattern: string, negated: boolean, directory: boolean, anchored: boolean}} rule
 * @param {string} relPath
 */
function matchesRule(rule, relPath) {
  const prefix = rule.anchored ? '^' : '(?:^|.*/)';
  const body = globToRegex(rule.pattern);
  // A directory pattern matches only files below that directory; a plain pattern may also name a directory.
  const suffix = rule.directory ? '/.+$' : '(?:/.*)?$';
  return new RegExp(`${prefix}${body}${suffix}`).test(relPath);
}

/**
 * Last matching include rule decides; ignored files match only when a rule includes them.
 * @param {{pattern: string, negated: boolean, directory: boolean, anchored: boolean}[]} rules
 * @param {string} relPath
 */
export function matchesInclude(rules, relPath) {
  let included = false;
  for (const rule of rules) {
    if (matchesRule(rule, relPath)) included = !rule.negated;
  }
  return included;
}

/** @param {string} relPath */
export function isSafeRelativePath(relPath) {
  if (!relPath || relPath.startsWith('/') || relPath.includes('\\') || /[\0\r\n]/.test(relPath)) return false;
  return relPath.split('/').every(segment => segment && segment !== '.' && segment !== '..');
}

/**
 * Cached directory listings so path type checks never read file contents.
 * @param {Platform} platform
 */
export function createEntryCache(platform) {
  /** @type {Map<string, Promise<import('../platform/contract.js').DirEntry[]>>} */
  const cache = new Map();
  return dir => {
    let pending = cache.get(dir);
    if (!pending) {
      pending = platform.fs.list(dir).catch(() => []);
      cache.set(dir, pending);
    }
    return pending;
  };
}

/**
 * Whether every existing component of a relative path is a regular file/directory (no symlinks).
 * @param {Platform} platform @param {string} root @param {string} relPath
 * @param {(dir: string) => Promise<import('../platform/contract.js').DirEntry[]>} entries
 * @param {boolean} [parentsOnly]
 */
export async function pathComponentsSafe(platform, root, relPath, entries, parentsOnly = false) {
  const segments = relPath.split('/');
  let dir = root;
  const limit = parentsOnly ? segments.length - 1 : segments.length;
  for (let i = 0; i < limit; i += 1) {
    const list = await entries(dir);
    const entry = list.find(item => item.name === segments[i]);
    if (!entry) return true;
    if (entry.isSymbolicLink) return false;
    if (i === segments.length - 1) return entry.isFile;
    if (!entry.isDirectory) return false;
    dir = `${dir}/${segments[i]}`;
  }
  return true;
}

/**
 * Copy one file with /bin/cp, never overwriting and never reading through fs.readText.
 * @param {Platform} platform @param {string} source @param {string} dest
 */
async function copyFile(platform, source, dest) {
  const dir = dest.slice(0, dest.lastIndexOf('/'));
  if (dir) await platform.fs.mkdirp(dir);
  const result = await platform.proc.run('/bin/cp', ['-P', source, dest], { cwd: dir || '/' });
  return result.code === 0;
}

/**
 * Copy ignored files matching .worktreeinclude from the origin folder into a fresh worktree.
 * Missing .worktreeinclude means nothing to copy. Existing files and symlinks are skipped.
 * @param {Platform} platform @param {{repo: string, worktree: string}} input
 * @returns {Promise<{copied: number}>}
 */
export async function copyWorktreeIncludes(platform, { repo, worktree }) {
  let text;
  try {
    text = await platform.fs.readText(`${repo}/.worktreeinclude`);
  } catch {
    return { copied: 0 };
  }
  const rules = parseIncludePatterns(text);
  if (!rules.length) return { copied: 0 };
  const listing = await runGit(platform, repo, ['ls-files', '--others', '--ignored', '--exclude-standard', '-z']);
  if (listing.code !== 0) throw new Error('Gagal membaca daftar file ignored untuk .worktreeinclude.');
  if (listing.truncated) throw new Error('Daftar file .worktreeinclude terlalu panjang.');
  const entries = createEntryCache(platform);
  let copied = 0;
  for (const relPath of listing.stdout.split('\0').filter(Boolean)) {
    if (!isSafeRelativePath(relPath) || !matchesInclude(rules, relPath)) continue;
    if (!await pathComponentsSafe(platform, repo, relPath, entries)) continue;
    if (!await pathComponentsSafe(platform, worktree, relPath, entries, true)) continue;
    const dest = `${worktree}/${relPath}`;
    if (await platform.fs.exists(dest)) continue;
    if (!await copyFile(platform, `${repo}/${relPath}`, dest)) {
      throw new Error('Gagal menyalin file .worktreeinclude ke worktree.');
    }
    copied += 1;
  }
  return { copied };
}

/**
 * Copy uncommitted tracked and untracked changes (but never ignored files) into a fresh worktree.
 * @param {Platform} platform @param {{repo: string, worktree: string}} input
 * @returns {Promise<{applied: boolean, copied: number}>}
 */
export async function carryUncommitted(platform, { repo, worktree }) {
  const diff = await runGit(platform, repo, ['diff', '--binary', 'HEAD']);
  if (diff.code !== 0) throw new Error('Gagal membaca perubahan lokal yang belum di-commit.');
  if (diff.truncated) throw new Error('Perubahan lokal terlalu besar untuk dibawa ke worktree.');
  let applied = false;
  if (diff.stdout) {
    const patch = await runGit(platform, worktree, ['apply', '--binary', '--whitespace=nowarn', '-'], diff.stdout);
    if (patch.code !== 0) throw new Error('Gagal menerapkan perubahan lokal di worktree.');
    applied = true;
  }
  const listing = await runGit(platform, repo, ['ls-files', '--others', '--exclude-standard', '-z']);
  if (listing.code !== 0) throw new Error('Gagal membaca file baru yang belum di-commit.');
  if (listing.truncated) throw new Error('Daftar file lokal terlalu panjang untuk dibawa ke worktree.');
  const entries = createEntryCache(platform);
  let copied = 0;
  for (const relPath of listing.stdout.split('\0').filter(Boolean)) {
    if (!isSafeRelativePath(relPath)) continue;
    if (!await pathComponentsSafe(platform, repo, relPath, entries)) continue;
    if (!await pathComponentsSafe(platform, worktree, relPath, entries, true)) continue;
    const dest = `${worktree}/${relPath}`;
    if (await platform.fs.exists(dest)) continue;
    if (!await copyFile(platform, `${repo}/${relPath}`, dest)) {
      throw new Error('Gagal menyalin file baru ke worktree.');
    }
    copied += 1;
  }
  return { applied, copied };
}
