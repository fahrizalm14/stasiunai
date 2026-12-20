// Pure parsers for session files written by Claude Code and Codex. Input is text, output is data:
// nothing here executes content, and malformed lines are skipped (a tail can start mid-line).

/** @typedef {{ role: 'user' | 'assistant', text: string }} SessionMessage */
/** @typedef {{ id: string, agent: 'claude' | 'codex', cwd: string, title: string, updatedAt: number,
 *   messageCount: number, messages: SessionMessage[] }} ParsedSession */

import { CATALOG_HEADER, SELECTED_SKILL_HEADER } from '../extensions.js';
import { APP_NOTE_HEADER, APP_NOTE_V5, LEGACY_APP_NOTE } from '../memory/prefix.js';
import { PLAN_MCP_HEADER } from '../turn-mcp.js';

export const MAX_IMPORT_MESSAGES = 200;
const NOTE_SEPARATOR = '\n\n---\n';
const LEGACY_CATALOG_HEADER = 'Only use the current StasiunAI catalog.';
const LEGACY_MCP_BLOCK = '\x60\x60\x60stasiunai-permission\nmcp\n\x60\x60\x60';
const CONTEXT_PREFIXES = [
  `${APP_NOTE_HEADER}\n`,
  APP_NOTE_V5,
  LEGACY_APP_NOTE,
  '{"sumber":"memori tersimpan",',
  '{"sumber":"pembaruan memori",',
  '[Pembaruan memori dari pengguna.',
  '[Konteks percakapan sebelumnya',
  '[Yang terjadi selama kamu tidak aktif',
  CATALOG_HEADER,
  SELECTED_SKILL_HEADER,
  PLAN_MCP_HEADER,
];
export const MAX_MESSAGE_CHARS = 8000;
const TITLE_CHARS = 80;

/** @param {string} text */
function parseLines(text) {
  const records = [];
  for (const line of String(text ?? '').split('\n')) {
    if (!line.trim()) continue;
    try {
      const value = JSON.parse(line);
      if (value && typeof value === 'object' && !Array.isArray(value)) records.push(value);
    } catch { /* A partial first line from `tail` is expected. */ }
  }
  return records;
}

/** @param {unknown} value @param {number} max */
export function cleanText(value, max = MAX_MESSAGE_CHARS) {
  if (typeof value !== 'string') return '';
  const text = value.trim();
  return Array.from(text).slice(0, max).join('');
}

/** @param {unknown} value */
function timestampOf(value) {
  const time = typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isFinite(time) ? time : 0;
}

function stripLegacyCatalog(text) {
  if (!text.startsWith(LEGACY_CATALOG_HEADER)) return text;
  const appNoteAt = text.indexOf(`\n\n${APP_NOTE_HEADER}\n`);
  if (appNoteAt >= 0) return text.slice(appNoteAt + 2);
  const sep = text.indexOf('\n\n');
  if (sep < 0) return '';
  let rest = text.slice(sep + 2);
  if (rest.startsWith(LEGACY_MCP_BLOCK)) {
    const afterMcp = rest.indexOf('\n\n');
    rest = afterMcp >= 0 ? rest.slice(afterMcp + 2) : '';
  }
  return rest;
}

/**
 * The app prepends its note and context blocks to the prompt. Those are not what the user typed.
 * @param {string} text
 */
export function stripAppNote(text) {
  // Version 6 extends the version 5 prefix; later turns chain memory/catalog blocks before the prompt.
  let rest = stripLegacyCatalog(text);
  while (CONTEXT_PREFIXES.some(prefix => rest.startsWith(prefix))) {
    const at = rest.indexOf(NOTE_SEPARATOR);
    if (at < 0) return '';
    rest = rest.slice(at + NOTE_SEPARATOR.length);
  }
  return rest;
}

/**
 * Messages from an ACP `session/load` replay. User chunks are one message each; assistant chunks are
 * grouped by messageId. Thoughts and tool calls are not part of the conversation text.
 * @param {{ sessionUpdate?: string, messageId?: string, content?: { type?: string, text?: string } }[]} updates
 * @returns {SessionMessage[]}
 */
export function acpReplayMessages(updates) {
  /** @type {{ role: 'user' | 'assistant', key: string, text: string }[]} */
  const grouped = [];
  for (const update of updates) {
    const kind = update?.sessionUpdate;
    if (kind !== 'user_message_chunk' && kind !== 'agent_message_chunk') continue;
    if (update.content?.type !== 'text' || typeof update.content.text !== 'string') continue;
    const role = kind === 'user_message_chunk' ? 'user' : 'assistant';
    // The replay sends each user message whole, so two user chunks in a row are two messages.
    const key = role === 'assistant' ? String(update.messageId ?? '') : '';
    const last = grouped.at(-1);
    if (role === 'assistant' && last && last.role === role && last.key === key) last.text += update.content.text;
    else grouped.push({ role, key, text: update.content.text });
  }
  const messages = [];
  for (const entry of grouped) {
    const text = cleanText(entry.role === 'user' ? stripAppNote(entry.text) : entry.text);
    if (text) messages.push({ role: entry.role, text });
  }
  return newest(messages);
}

/** Keep the newest messages, the part a user needs to continue. @param {SessionMessage[]} messages */
function newest(messages) {
  return messages.slice(-MAX_IMPORT_MESSAGES);
}

/** Codex injects instructions and environment as user-role messages; they are not conversation. */
function isInjectedCodexText(text) {
  return /^#\s*AGENTS\.md instructions/i.test(text) || /^<\/?(?:environment_context|user_instructions|INSTRUCTIONS)/.test(text);
}

/**
 * Parse Claude Code session JSONL (one file per session, records keyed by `type`).
 * @param {string} text
 * @param {{ id: string, mtime?: number }} info
 * @returns {ParsedSession}
 */
export function parseClaudeSession(text, { id, mtime = 0 }) {
  let cwd = '';
  let aiTitle = '';
  let firstUser = '';
  let updatedAt = mtime;
  /** @type {SessionMessage[]} */
  const messages = [];
  for (const record of parseLines(text)) {
    if (!cwd && typeof record.cwd === 'string') cwd = record.cwd;
    updatedAt = Math.max(updatedAt, timestampOf(record.timestamp));
    if (record.type === 'ai-title' && typeof record.aiTitle === 'string') aiTitle = record.aiTitle;
    if (record.isSidechain || record.isMeta) continue;
    const content = record.message?.content;
    if (record.type === 'user') {
      // A user record can carry only tool results; those are not something the user typed.
      const body = typeof content === 'string' ? content
        : Array.isArray(content) ? content.filter(block => block?.type === 'text').map(block => block.text).join('\n') : '';
      const clean = cleanText(stripAppNote(body));
      if (!clean) continue;
      if (!firstUser) firstUser = clean;
      messages.push({ role: 'user', text: clean });
    } else if (record.type === 'assistant' && Array.isArray(content)) {
      const clean = cleanText(content.filter(block => block?.type === 'text').map(block => block.text).join('\n'));
      if (clean) messages.push({ role: 'assistant', text: clean });
    }
  }
  const title = cleanText(aiTitle || firstUser, TITLE_CHARS).replace(/\s+/g, ' ').trim();
  return { id, agent: 'claude', cwd, title, updatedAt, messageCount: messages.length, messages: newest(messages) };
}

/**
 * Parse a Codex rollout JSONL. The session_meta record holds the id and folder.
 * @param {string} text
 * @param {{ id: string, mtime?: number, threadName?: string }} info
 * @returns {ParsedSession}
 */
export function parseCodexRollout(text, { id, mtime = 0, threadName = '' }) {
  let cwd = '';
  let firstUser = '';
  let updatedAt = mtime;
  /** @type {SessionMessage[]} */
  const messages = [];
  for (const record of parseLines(text)) {
    updatedAt = Math.max(updatedAt, timestampOf(record.timestamp));
    if (record.type === 'session_meta' && typeof record.payload?.cwd === 'string') cwd ||= record.payload.cwd;
    if (record.type !== 'response_item' || record.payload?.type !== 'message') continue;
    const { role, content } = record.payload;
    if (role !== 'user' && role !== 'assistant') continue;
    const body = Array.isArray(content)
      ? content.filter(block => block?.type === 'input_text' || block?.type === 'output_text').map(block => block.text).join('\n')
      : '';
    const clean = cleanText(role === 'user' ? stripAppNote(body) : body);
    if (!clean || (role === 'user' && isInjectedCodexText(clean))) continue;
    if (role === 'user' && !firstUser) firstUser = clean;
    messages.push({ role, text: clean });
  }
  const title = cleanText(threadName || firstUser, TITLE_CHARS).replace(/\s+/g, ' ').trim();
  return { id, agent: 'codex', cwd, title, updatedAt, messageCount: messages.length, messages: newest(messages) };
}

/**
 * Read the newest Codex thread name for one session id from session_index.jsonl text.
 * @param {string} text @param {string} id
 */
export function codexThreadName(text, id) {
  let name = '';
  for (const record of parseLines(text)) {
    if (record.id === id && typeof record.thread_name === 'string' && record.thread_name.trim()) name = record.thread_name;
  }
  return name;
}
