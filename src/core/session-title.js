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

/** @typedef {import('../platform/contract.js').Platform} Platform */

import { quoteParameter } from './store/sqlite.js';

const MAX_TITLE_LENGTH = 240;
const SQLITE_BIN = '/usr/bin/sqlite3';
const AGY_SUMMARIES = '.gemini/antigravity-cli/conversation_summaries.db';

/**
 * Claude Code stores project folders under the working directory with every
 * non-alphanumeric character replaced by `-`.
 * @param {string} cwd
 */
export function claudeProjectDir(cwd) {
  return cwd.replace(/[^a-zA-Z0-9]/g, '-');
}

/**
 * Return the newest Claude AI title in a session JSONL, or null.
 * @param {string} text
 * @returns {string | null}
 */
export function parseClaudeAiTitle(text) {
  let title = null;
  for (const line of text.split('\n')) {
    if (!line.includes('"ai-title"')) continue;
    try {
      const record = JSON.parse(line);
      if (record?.type === 'ai-title') title = cleanTitle(record.aiTitle) ?? title;
    } catch { /* Partial lines can appear while the CLI is still writing. */ }
  }
  return title;
}

/**
 * Return the newest Codex thread name for one session id, or null.
 * @param {string} text
 * @param {string} sessionId
 * @returns {string | null}
 */
export function parseCodexThreadName(text, sessionId) {
  let title = null;
  for (const line of text.split('\n')) {
    if (!line.includes(sessionId)) continue;
    try {
      const record = JSON.parse(line);
      if (record?.id === sessionId) title = cleanTitle(record.thread_name) ?? title;
    } catch { /* Skip malformed index lines. */ }
  }
  return title;
}

/**
 * Read a CLI session title. Missing files or unknown agents return null.
 * @param {Platform} platform
 * @param {{ agent: string, sessionId: string, cwd?: string | null }} input
 * @returns {Promise<string | null>}
 */
export async function readCliSessionTitle(platform, { agent, sessionId, cwd }) {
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
 * @param {Platform} platform
 * @param {string} dbPath
 * @param {string} sessionId
 * @returns {Promise<string | null>}
 */
export async function readAgyTitle(platform, dbPath, sessionId) {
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
  const [row] = JSON.parse(result.stdout);
  return cleanTitle(row?.title) ?? cleanTitle(row?.preview);
}

/** @param {unknown} value */
function cleanTitle(value) {
  if (typeof value !== 'string') return null;
  const clean = value.replace(/\s+/g, ' ').trim();
  return clean ? Array.from(clean).slice(0, MAX_TITLE_LENGTH).join('') : null;
}
