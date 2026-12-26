// Find resumable sessions on disk. Only session files are read, and every read is bounded:
// a few hundred candidate names, a short head/tail per file, never a whole large transcript.

import type { Platform } from '../../platform/contract.js';
import { claudeProjectDir } from '../session-title.js';
import { codexThreadName, parseClaudeSession, parseCodexRollout, type SessionMessage } from './parse.js';
import { listAgySessions, replayAgySession } from './acp.js';

export interface CliSessionItem {
  id: string;
  agent: 'claude' | 'codex' | 'agy';
  title: string;
  cwd: string;
  updatedAt: number;
  messageCount: number;
  path: string;
}

export interface ScanOptions {
  cwd: string;
  limit?: number;
  exclude?: Set<string>;
}

/** A session file with its modification time, before it is read. */
interface Candidate {
  path: string;
  id: string;
  mtime: number;
}

const MAX_CANDIDATES = 300;
const MAX_DAYS_SCANNED = 90;
const HEAD_LINES = 80;
const TAIL_LINES = 300;
const DETAIL_TAIL_LINES = 2000;
const MAX_CODEX_READS = 80;
const COUNT_PATTERN: Record<'claude' | 'codex', string> = {
  claude: '"type":"(user|assistant)"',
  codex: '"role":"(user|assistant)"',
};

/** Stdout of a command, or '' when it fails. */
async function run(platform: Platform, cmd: string, args: string[]): Promise<string> {
  const result = await platform.proc.run(cmd, args, { timeout: 5000 });
  return result.code === 0 ? result.stdout : '';
}

/**
 * Modification times for many paths in one call. Missing files map to 0.
 */
async function mtimes(platform: Platform, paths: string[]): Promise<number[]> {
  if (!paths.length) return [];
  const out = await run(platform, '/usr/bin/stat', ['-f', '%m', '--', ...paths]);
  const values = out.split('\n').filter(Boolean).map(line => Number(line) * 1000);
  return paths.map((_, index) => (Number.isFinite(values[index]) ? values[index] : 0));
}

const tail = (platform: Platform, path: string, lines: number): Promise<string> =>
  run(platform, '/usr/bin/tail', ['-n', String(lines), '--', path]);
const head = (platform: Platform, path: string, lines: number): Promise<string> =>
  run(platform, '/usr/bin/head', ['-n', String(lines), '--', path]);

/** Approximate message count from the transcript; exact counts need a full parse. */
async function countMessages(platform: Platform, agent: 'claude' | 'codex', path: string): Promise<number> {
  const out = await run(platform, '/usr/bin/grep', ['-c', '-E', COUNT_PATTERN[agent], '--', path]);
  const count = Number.parseInt(out.trim(), 10);
  return Number.isFinite(count) ? count : 0;
}

/** Names of the subfolders of `base`, one level. Unreadable folders list as empty. */
async function listDirs(platform: Platform, base: string): Promise<string[]> {
  try {
    return (await platform.fs.list(base)).filter(entry => entry.isDirectory).map(entry => entry.name);
  } catch {
    return [];
  }
}

/** Names of the plain files in `folder`. Unreadable folders list as empty. */
async function listFiles(platform: Platform, folder: string): Promise<string[]> {
  try {
    return (await platform.fs.list(folder)).filter(entry => entry.isFile).map(entry => entry.name);
  } catch {
    return [];
  }
}

/**
 * Folder the chat works in: `~` means the home folder, and trailing slashes are dropped.
 */
export async function normalizeFolder(platform: Platform, cwd: string): Promise<string> {
  const home = await platform.fs.home();
  const raw = !cwd || cwd === '~' ? home : cwd.startsWith('~/') ? home + cwd.slice(1) : cwd;
  return raw.length > 1 ? raw.replace(/\/+$/, '') : raw;
}

/** Describe each candidate in order, skipping the ones `describe` rejects with null. */
async function describeCandidates(
  newest: Candidate[],
  describe: (entry: Candidate) => Promise<CliSessionItem | null>,
): Promise<CliSessionItem[]> {
  const items: CliSessionItem[] = [];
  for (const entry of newest) {
    const item = await describe(entry);
    if (item) items.push(item);
  }
  return items;
}

/**
 * Sessions that belong to one folder: Claude Code files them under ~/.claude/projects/<encoded cwd>/,
 * so only that folder is listed. Sessions already attached to a chat (`exclude`) are skipped.
 */
export async function scanClaudeSessions(
  platform: Platform,
  { cwd, limit = 40, exclude = new Set<string>() }: ScanOptions,
): Promise<CliSessionItem[]> {
  const folder = await normalizeFolder(platform, cwd);
  const home = await platform.fs.home();
  const dir = `${home}/.claude/projects/${claudeProjectDir(folder)}`;
  const candidates = (await listFiles(platform, dir))
    .filter(name => name.endsWith('.jsonl'))
    .map(name => ({ path: `${dir}/${name}`, id: name.slice(0, -'.jsonl'.length) }))
    .filter(entry => !exclude.has(entry.id))
    .slice(0, MAX_CANDIDATES);
  const times = await mtimes(platform, candidates.map(item => item.path));
  const newest: Candidate[] = candidates.map((item, index) => ({ ...item, mtime: times[index] }))
    .sort((a, b) => b.mtime - a.mtime).slice(0, limit);
  return describeCandidates(newest, async entry => {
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
 */
export async function scanCodexSessions(
  platform: Platform,
  { cwd, limit = 40, exclude = new Set<string>() }: ScanOptions,
): Promise<CliSessionItem[]> {
  const folder = await normalizeFolder(platform, cwd);
  const home = await platform.fs.home();
  const base = `${home}/.codex/sessions`;
  const candidates: { path: string; id: string }[] = [];
  let days = 0;
  const desc = (names: string[]): string[] => names.filter(name => /^\d+$/.test(name)).sort((a, b) => b.localeCompare(a));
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
  const newest: Candidate[] = candidates.map((item, index) => ({ ...item, mtime: times[index] }))
    .sort((a, b) => b.mtime - a.mtime);
  let index = '';
  try { index = await platform.fs.readText(`${home}/.codex/session_index.jsonl`); } catch { /* Titles fall back to the first prompt. */ }
  const items: CliSessionItem[] = [];
  let reads = 0;
  for (const entry of newest) {
    if (items.length >= limit || reads >= MAX_CODEX_READS) break;
    reads += 1;
    const headText = await head(platform, entry.path, HEAD_LINES);
    const threadName = codexThreadName(index, entry.id);
    const parsed = parseCodexRollout(headText, { id: entry.id, mtime: entry.mtime, threadName });
    if (!parsed.cwd || parsed.cwd !== folder) continue;
    const text = `${headText}\n${await tail(platform, entry.path, TAIL_LINES)}`;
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
 */
export async function scanAgySessions(
  platform: Platform,
  { cwd, limit = 40, exclude = new Set<string>() }: ScanOptions,
): Promise<CliSessionItem[]> {
  const folder = await normalizeFolder(platform, cwd);
  return listAgySessions(platform, { folder, limit, exclude });
}

/** Rollout names end with the session UUID: rollout-<timestamp>-<uuid>.jsonl. */
function sessionIdOf(name: string): string {
  const match = name.match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i);
  return match ? match[1] : name.replace(/\.jsonl$/, '');
}

/**
 * Read the newest messages of one listed session for import. The file is read from its tail only.
 */
export async function readSessionForImport(
  platform: Platform,
  item: CliSessionItem,
): Promise<{ item: CliSessionItem; messages: SessionMessage[]; cwd: string }> {
  if (item.agent === 'agy') {
    return { item, messages: await replayAgySession(platform, { id: item.id, cwd: item.cwd }), cwd: item.cwd };
  }
  const text = await tail(platform, item.path, DETAIL_TAIL_LINES);
  const parsed = item.agent === 'claude'
    ? parseClaudeSession(text, { id: item.id, mtime: item.updatedAt })
    : parseCodexRollout(text, { id: item.id, mtime: item.updatedAt, threadName: item.title });
  return { item, messages: parsed.messages, cwd: item.cwd };
}
