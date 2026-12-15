// Legacy managed block cleanup. StasiunAI no longer writes memory into agent rules files
// (~/.claude, ~/.codex, ~/.gemini); memory travels in the first message of a new session.
// What remains: cutting an old block between the markers, only when the user asks.

import { normalizeAbsolutePath } from '../scoped-files.js';

export const BEGIN = '<!-- stasiunai:begin -->';
export const END = '<!-- stasiunai:end -->';

/** Agent rules files that older versions wrote a managed block into (relative to home). */
export const LEGACY_FILES = ['.claude/CLAUDE.md', '.codex/AGENTS.md', '.gemini/AGENTS.md'];

/**
 * Cut the block between the markers (inclusive). Text outside the markers is never touched.
 * Returns the input unchanged when there is no block, and null when markers are corrupt.
 * @param {string} current
 * @returns {string|null}
 */
export function removeBlockText(current) {
  const begins = current.split(BEGIN).length - 1;
  const ends = current.split(END).length - 1;
  if (begins !== ends || begins > 1) return null;
  if (begins === 0) return current;
  const start = current.indexOf(BEGIN);
  const stop = current.indexOf(END);
  if (stop < start) return null;
  const before = current.slice(0, start);
  const after = current.slice(stop + END.length);
  return `${before.replace(/\n+$/, before.trim() ? '\n' : '')}${after.replace(/^\n+/, '')}`;
}

/**
 * Remove the managed block from one file, atomically, only when it changes.
 * @param {import('../../platform/contract.js').Platform} platform
 * @param {string} file Absolute path.
 * @returns {Promise<'removed'|'none'|'missing'|'corrupt'>}
 */
export async function removeBlock(platform, file) {
  const fs = platform.fs;
  if (!(await fs.exists(file))) return 'missing';
  const current = await fs.readText(file);
  const next = removeBlockText(current);
  if (next === null) return 'corrupt';
  if (next === current) return 'none';
  const tmp = `${file}.stasiunai.tmp`;
  await fs.writeText(tmp, next);
  await fs.rename(tmp, file);
  return 'removed';
}

/**
 * User-confirmed cleanup of all legacy files.
 * @param {import('../../platform/contract.js').Platform} platform
 * @param {{ home?: string }} [options]
 */
export async function cleanLegacyBlocks(platform, { home } = {}) {
  const root = home ?? await platform.fs.home();
  const results = [];
  for (const rel of LEGACY_FILES) {
    const path = `${root}/${rel}`;
    results.push({ path, status: await removeBlock(platform, path) });
  }
  return results;
}

/**
 * Link per-project files without duplicating tokens: only create CLAUDE.md -> @AGENTS.md
 * inside the project folder when AGENTS.md exists and CLAUDE.md does not. Never overwrites.
 * @param {import('../../platform/contract.js').Platform} platform
 * @param {string} cwd Absolute project folder.
 */
export async function ensureProjectLink(platform, cwd) {
  if (!cwd || cwd === '/' || normalizeAbsolutePath(cwd) !== cwd) return false;
  const agents = `${cwd}/AGENTS.md`;
  const claude = `${cwd}/CLAUDE.md`;
  if (!(await platform.fs.exists(agents))) return false;
  const result = await platform.proc.run('/usr/bin/perl', [
    '-MFcntl=:DEFAULT', '-MErrno=EEXIST', '-e',
    'sysopen(my $file, $ARGV[0], O_WRONLY | O_CREAT | O_EXCL) or exit($! == EEXIST ? 2 : 1); print {$file} "\\@AGENTS.md\\n" or exit 1; close($file) or exit 1;',
    '--', claude,
  ]);
  if (result.code === 2) return false;
  if (result.code !== 0) throw new Error('Gagal membuat CLAUDE.md proyek.');
  return true;
}
