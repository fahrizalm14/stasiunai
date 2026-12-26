/**
 * Read the title a CLI already assigned to one of its sessions, so a StasiunAI chat
 * shows the same name as `claude`, `codex`, or Antigravity would.
 *
 * Claude Code appends `{"type":"ai-title","aiTitle":...}` to its session JSONL.
 * Codex keeps `{"id":...,"thread_name":...}` lines in `~/.codex/session_index.jsonl`.
 * Antigravity CLI keeps `conversation_summaries(conversation_id, title, preview)` in
 * `~/.gemini/antigravity-cli/conversation_summaries.db`, as documented by mrexodia/agent-cost-dashboard.
 * All of these are data: they are parsed or queried read-only and never executed.
 */

import type { Platform } from '../platform/contract.js';
import { quoteParameter } from './store/sqlite.js';
import { asList, field } from './untrusted.js';

const MAX_TITLE_LENGTH = 240;
const SQLITE_BIN = '/usr/bin/sqlite3';
const AGY_SUMMARIES = '.gemini/antigravity-cli/conversation_summaries.db';

/**
 * Claude Code stores project folders under the working directory with every
 * non-alphanumeric character replaced by `-`.
 */
export function claudeProjectDir(cwd: string): string {
  return cwd.replace(/[^a-zA-Z0-9]/g, '-');
}

/**
 * Return the newest Claude AI title in a session JSONL, or null.
 */
export function parseClaudeAiTitle(text: string): string | null {
  let title = null;
  for (const line of text.split('\n')) {
    if (!line.includes('"ai-title"')) continue;
    try {
      const record: unknown = JSON.parse(line);
      if (field(record, 'type') === 'ai-title') title = cleanTitle(field(record, 'aiTitle')) ?? title;
    } catch { /* Partial lines can appear while the CLI is still writing. */ }
  }
  return title;
}

/**
 * Return the newest Codex thread name for one session id, or null.
 */
export function parseCodexThreadName(text: string, sessionId: string): string | null {
  let title = null;
  for (const line of text.split('\n')) {
    if (!line.includes(sessionId)) continue;
    try {
      const record: unknown = JSON.parse(line);
      if (field(record, 'id') === sessionId) title = cleanTitle(field(record, 'thread_name')) ?? title;
    } catch { /* Skip malformed index lines. */ }
  }
  return title;
}

/**
 * Read a CLI session title. Missing files or unknown agents return null.
 */
export async function readCliSessionTitle(
  platform: Platform,
  { agent, sessionId, cwd }: { agent: string, sessionId: string, cwd?: string | null },
): Promise<string | null> {
  try {
    if (agent === 'claude') {
      const home = await platform.fs.home();
      const folder = claudeProjectDir(cwd || home);
      const text = await platform.fs.readText(`${home}/.claude/projects/${folder}/${sessionId}.jsonl`);
      return parseClaudeAiTitle(text);
    }
    if (agent === 'codex') {
      const home = await platform.fs.home();
      const text = await platform.fs.readText(`${home}/.codex/session_index.jsonl`);
      return parseCodexThreadName(text, sessionId);
    }
    if (agent === 'agy') {
      const home = await platform.fs.home();
      return await readAgyTitle(platform, `${home}/${AGY_SUMMARIES}`, sessionId);
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Query the Antigravity summary store read-only. The session id is bound as a parameter, never spliced into SQL.
 */
export async function readAgyTitle(platform: Platform, dbPath: string, sessionId: string): Promise<string | null> {
  const input = [
    '.bail on',
    '.timeout 2000',
    '.parameter init',
    `.parameter set :conversationId ${quoteParameter(sessionId)}`,
    'SELECT title, preview FROM conversation_summaries WHERE conversation_id = :conversationId LIMIT 1;',
    '',
  ].join('\n');
  const result = await platform.proc.run(SQLITE_BIN, ['-readonly', '-json', '--', dbPath], { input, timeout: 5000 });
  if (result.code !== 0 || result.truncated || !result.stdout.trim()) return null;
  const [row] = asList(JSON.parse(result.stdout));
  return cleanTitle(field(row, 'title')) ?? cleanTitle(field(row, 'preview'));
}

/** A single-line title, trimmed and capped in length, or null when empty or not text. */
function cleanTitle(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const clean = value.replace(/\s+/g, ' ').trim();
  return clean ? Array.from(clean).slice(0, MAX_TITLE_LENGTH).join('') : null;
}
