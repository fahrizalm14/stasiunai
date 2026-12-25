// Find resumable sessions on disk. Only session files are read, and every read is bounded:
// a few hundred candidate names, a short head/tail per file, never a whole large transcript.

import { claudeProjectDir } from '../session-title.js';
import { codexThreadName, parseClaudeSession, parseCodexRollout } from './parse.js';
import { listAgySessions, replayAgySession } from './acp.js';

/** @typedef {import('../../platform/contract.js').Platform} Platform */
/** @typedef {{ id: string, agent: 'claude' | 'codex' | 'agy', title: string, cwd: string, updatedAt: number,
 *   messageCount: number, path: string }} CliSessionItem */

const MAX_CANDIDATES = 300;
const MAX_DAYS_SCANNED = 90;
const HEAD_LINES = 80;
const TAIL_LINES = 300;
const DETAIL_TAIL_LINES = 2000;
const MAX_CODEX_READS = 80;
const COUNT_PATTERN = {
  claude: '"type":"(user|assistant)"',
  codex: '"role":"(user|assistant)"',
};

/** @param {Platform} platform @param {string[]} args */
async function run(platform, cmd, args) {
  const result = await platform.proc.run(cmd, args, { timeout: 5000 });
  return result.code === 0 ? result.stdout : '';
}

/**
 * Modification times for many paths in one call. Missing files map to 0.
 * @param {Platform} platform @param {string[]} paths @returns {Promise<number[]>}
 */
async function mtimes(platform, paths) {
  if (!paths.length) return [];
  const out = await run(platform, '/usr/bin/stat', ['-f', '%m', '--', ...paths]);
  const values = out.split('\n').filter(Boolean).map(line => Number(line) * 1000);
  return paths.map((_, index) => (Number.isFinite(values[index]) ? values[index] : 0));
}

/** @param {Platform} platform @param {string} path @param {number} lines */
const tail = (platform, path, lines) => run(platform, '/usr/bin/tail', ['-n', String(lines), '--', path]);
/** @param {Platform} platform @param {string} path @param {number} lines */
const head = (platform, path, lines) => run(platform, '/usr/bin/head', ['-n', String(lines), '--', path]);

/** Approximate message count from the transcript; exact counts need a full parse. */
async function countMessages(platform, agent, path) {
  const out = await run(platform, '/usr/bin/grep', ['-c', '-E', COUNT_PATTERN[agent], '--', path]);
  const count = Number.parseInt(out.trim(), 10);
  return Number.isFinite(count) ? count : 0;
}

/** @param {Platform} platform @param {string} base @returns {Promise<string[]>} names, one folder level */
async function listDirs(platform, base) {
  try {
    return (await platform.fs.list(base)).filter(entry => entry.isDirectory).map(entry => entry.name);
  } catch {
    return [];
  }
}

/** @param {Platform} platform @param {string} folder */
async function listFiles(platform, folder) {
  try {
    return (await platform.fs.list(folder)).filter(entry => entry.isFile).map(entry => entry.name);
  } catch {
    return [];
  }
}

/** Folder the chat works in: `~` means the home folder, and trailing slashes are dropped. @param {Platform} platform @param {string} cwd */
export async function normalizeFolder(platform, cwd) {
  const home = await platform.fs.home();
  const raw = !cwd || cwd === '~' ? home : cwd.startsWith('~/') ? home + cwd.slice(1) : cwd;
  return raw.length > 1 ? raw.replace(/\/+$/, '') : raw;
}

/** @param {Platform} platform @param {{ path: string, id: string, mtime: number }[]} newest */
async function describeCandidates(platform, newest, describe) {
  const items = [];
  for (const entry of newest) {
    const item = await describe(entry);
    if (item) items.push(item);
  }
  return items;
}

/**
 * Sessions that belong to one folder: Claude Code files them under ~/.claude/projects/<encoded cwd>/,
 * so only that folder is listed. Sessions already attached to a chat (`exclude`) are skipped.
 * @param {Platform} platform @param {{ cwd: string, limit?: number, exclude?: Set<string> }} options
 * @returns {Promise<CliSessionItem[]>}
 */
export async function scanClaudeSessions(platform, { cwd, limit = 40, exclude = new Set() }) {
  const folder = await normalizeFolder(platform, cwd);
  const home = await platform.fs.home();
  const dir = `${home}/.claude/projects/${claudeProjectDir(folder)}`;
  const candidates = (await listFiles(platform, dir))
    .filter(name => name.endsWith('.jsonl'))
    .map(name => ({ path: `${dir}/${name}`, id: name.slice(0, -'.jsonl'.length) }))
    .filter(entry => !exclude.has(entry.id))
    .slice(0, MAX_CANDIDATES);
  const times = await mtimes(platform, candidates.map(item => item.path));
  const newest = candidates.map((item, index) => ({ ...item, mtime: times[index] }))
    .sort((a, b) => b.mtime - a.mtime).slice(0, limit);
  return describeCandidates(platform, newest, async entry => {
    const text = `${await head(platform, entry.path, HEAD_LINES)}\n${await tail(platform, entry.path, TAIL_LINES)}`;
    const parsed = parseClaudeSession(text, { id: entry.id, mtime: entry.mtime });
    return {
      id: entry.id, agent: 'claude', title: parsed.title, cwd: parsed.cwd || folder,
      updatedAt: parsed.updatedAt || entry.mtime, messageCount: await countMessages(platform, 'claude', entry.path),
      path: entry.path,
    };
  });
}

/**
 * Codex keeps every folder's rollouts under ~/.codex/sessions/YYYY/MM/DD/, so the newest rollouts are
 * read until enough of them belong to this folder. The read count is capped to stay quick.
 * @param {Platform} platform @param {{ cwd: string, limit?: number, exclude?: Set<string> }} options
 * @returns {Promise<CliSessionItem[]>}
 */
export async function scanCodexSessions(platform, { cwd, limit = 40, exclude = new Set() }) {
  const folder = await normalizeFolder(platform, cwd);
  const home = await platform.fs.home();
  const base = `${home}/.codex/sessions`;
  const candidates = [];
  let days = 0;
  const desc = names => names.filter(name => /^\d+$/.test(name)).sort((a, b) => b.localeCompare(a));
  for (const year of desc(await listDirs(platform, base))) {
    for (const month of desc(await listDirs(platform, `${base}/${year}`))) {
      for (const day of desc(await listDirs(platform, `${base}/${year}/${month}`))) {
        const folderPath = `${base}/${year}/${month}/${day}`;
        days += 1;
        for (const name of await listFiles(platform, folderPath)) {
          if (!/^rollout-.*\.jsonl$/.test(name)) continue;
          const id = sessionIdOf(name);
          if (!exclude.has(id)) candidates.push({ path: `${folderPath}/${name}`, id });
        }
        if (candidates.length >= MAX_CANDIDATES || days >= MAX_DAYS_SCANNED) break;
      }
      if (candidates.length >= MAX_CANDIDATES || days >= MAX_DAYS_SCANNED) break;
    }
    if (candidates.length >= MAX_CANDIDATES || days >= MAX_DAYS_SCANNED) break;
  }
  const times = await mtimes(platform, candidates.map(item => item.path));
  const newest = candidates.map((item, index) => ({ ...item, mtime: times[index] }))
    .sort((a, b) => b.mtime - a.mtime);
  let index = '';
  try { index = await platform.fs.readText(`${home}/.codex/session_index.jsonl`); } catch { /* Titles fall back to the first prompt. */ }
  const items = [];
  let reads = 0;
  for (const entry of newest) {
    if (items.length >= limit || reads >= MAX_CODEX_READS) break;
    reads += 1;
    const head_ = await head(platform, entry.path, HEAD_LINES);
    const threadName = codexThreadName(index, entry.id);
    const parsed = parseCodexRollout(head_, { id: entry.id, mtime: entry.mtime, threadName });
    if (!parsed.cwd || parsed.cwd !== folder) continue;
    const text = `${head_}\n${await tail(platform, entry.path, TAIL_LINES)}`;
    const full = parseCodexRollout(text, { id: entry.id, mtime: entry.mtime, threadName });
    items.push({
      id: entry.id, agent: 'codex', title: full.title, cwd: parsed.cwd,
      updatedAt: full.updatedAt || entry.mtime, messageCount: await countMessages(platform, 'codex', entry.path), path: entry.path,
    });
  }
  return items;
}

/**
 * Antigravity lists its own sessions per folder through `agy acp`.
 * @param {Platform} platform @param {{ cwd: string, limit?: number, exclude?: Set<string> }} options
 */
export async function scanAgySessions(platform, { cwd, limit = 40, exclude = new Set() }) {
  const folder = await normalizeFolder(platform, cwd);
  return listAgySessions(platform, { folder, limit, exclude });
}

/** Rollout names end with the session UUID: rollout-<timestamp>-<uuid>.jsonl. */
function sessionIdOf(name) {
  const match = name.match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i);
  return match ? match[1] : name.replace(/\.jsonl$/, '');
}

/**
 * Read the newest messages of one listed session for import. The file is read from its tail only.
 * @param {Platform} platform @param {CliSessionItem} item
 * @returns {Promise<{ item: CliSessionItem, messages: import('./parse.js').SessionMessage[], cwd: string }>}
 */
export async function readSessionForImport(platform, item) {
  if (item.agent === 'agy') {
    return { item, messages: await replayAgySession(platform, { id: item.id, cwd: item.cwd }), cwd: item.cwd };
  }
  const text = await tail(platform, item.path, DETAIL_TAIL_LINES);
  const parsed = item.agent === 'claude'
    ? parseClaudeSession(text, { id: item.id, mtime: item.updatedAt })
    : parseCodexRollout(text, { id: item.id, mtime: item.updatedAt, threadName: item.title });
  return { item, messages: parsed.messages, cwd: item.cwd };
}
