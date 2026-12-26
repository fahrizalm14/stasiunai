// Pure parsers for session files written by Claude Code and Codex. Input is text, output is data:
// nothing here executes content, and malformed lines are skipped (a tail can start mid-line).

import { CATALOG_HEADER, SELECTED_SKILL_HEADER } from '../extensions.js';
import { APP_NOTE_HEADER, APP_NOTE_V5, LEGACY_APP_NOTE } from '../memory/prefix.js';
import { PLAN_MCP_HEADER } from '../turn-mcp.js';
import { asList, field, isRecord, str, type Loose } from '../untrusted.js';

export interface SessionMessage {
  role: 'user' | 'assistant';
  text: string;
}

export interface ParsedSession {
  id: string;
  agent: 'claude' | 'codex';
  cwd: string;
  title: string;
  updatedAt: number;
  messageCount: number;
  messages: SessionMessage[];
}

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

/** Parse each non-empty line as a JSON object; lines that are not objects are skipped. */
function parseLines(text: string): Loose[] {
  const records: Loose[] = [];
  for (const line of String(text ?? '').split('\n')) {
    if (!line.trim()) continue;
    try {
      const value: unknown = JSON.parse(line);
      if (isRecord(value)) records.push(value);
    } catch { /* A partial first line from `tail` is expected. */ }
  }
  return records;
}

/** The first `max` characters of a trimmed string, or '' for non-strings. */
export function cleanText(value: unknown, max = MAX_MESSAGE_CHARS): string {
  if (typeof value !== 'string') return '';
  const text = value.trim();
  return Array.from(text).slice(0, max).join('');
}

function timestampOf(value: unknown): number {
  const time = typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isFinite(time) ? time : 0;
}

function stripLegacyCatalog(text: string): string {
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
 */
export function stripAppNote(text: string): string {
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
 */
export function acpReplayMessages(updates: unknown[]): SessionMessage[] {
  const grouped: { role: 'user' | 'assistant'; key: string; text: string }[] = [];
  for (const update of updates) {
    const kind = field(update, 'sessionUpdate');
    if (kind !== 'user_message_chunk' && kind !== 'agent_message_chunk') continue;
    const content = field(update, 'content');
    const chunk = field(content, 'type') === 'text' ? field(content, 'text') : undefined;
    if (typeof chunk !== 'string') continue;
    const role = kind === 'user_message_chunk' ? 'user' : 'assistant';
    // The replay sends each user message whole, so two user chunks in a row are two messages.
    const key = role === 'assistant' ? String(field(update, 'messageId') ?? '') : '';
    const last = grouped.at(-1);
    if (role === 'assistant' && last && last.role === role && last.key === key) last.text += chunk;
    else grouped.push({ role, key, text: chunk });
  }
  const messages: SessionMessage[] = [];
  for (const entry of grouped) {
    const text = cleanText(entry.role === 'user' ? stripAppNote(entry.text) : entry.text);
    if (text) messages.push({ role: entry.role, text });
  }
  return newest(messages);
}

/** Keep the newest messages, the part a user needs to continue. */
function newest(messages: SessionMessage[]): SessionMessage[] {
  return messages.slice(-MAX_IMPORT_MESSAGES);
}

/** Codex injects instructions and environment as user-role messages; they are not conversation. */
function isInjectedCodexText(text: string): boolean {
  return /^#\s*AGENTS\.md instructions/i.test(text) || /^<\/?(?:environment_context|user_instructions|INSTRUCTIONS)/.test(text);
}

/** Join the text of the blocks whose `type` is one of `types`. Non-text blocks are dropped. */
function joinBlockText(content: unknown, types: readonly string[]): string {
  return asList(content)
    .filter(block => types.includes(String(field(block, 'type'))))
    .map(block => field(block, 'text'))
    .join('\n');
}

/**
 * Parse Claude Code session JSONL (one file per session, records keyed by `type`).
 */
export function parseClaudeSession(text: string, { id, mtime = 0 }: { id: string; mtime?: number }): ParsedSession {
  let cwd = '';
  let aiTitle = '';
  let firstUser = '';
  let updatedAt = mtime;
  const messages: SessionMessage[] = [];
  for (const record of parseLines(text)) {
    if (!cwd) cwd = str(field(record, 'cwd'));
    updatedAt = Math.max(updatedAt, timestampOf(field(record, 'timestamp')));
    const title = field(record, 'aiTitle');
    if (field(record, 'type') === 'ai-title' && typeof title === 'string') aiTitle = title;
    if (field(record, 'isSidechain') || field(record, 'isMeta')) continue;
    const content = field(field(record, 'message'), 'content');
    if (field(record, 'type') === 'user') {
      // A user record can carry only tool results; those are not something the user typed.
      const body = typeof content === 'string' ? content : joinBlockText(content, ['text']);
      const clean = cleanText(stripAppNote(body));
      if (!clean) continue;
      if (!firstUser) firstUser = clean;
      messages.push({ role: 'user', text: clean });
    } else if (field(record, 'type') === 'assistant' && Array.isArray(content)) {
      const clean = cleanText(joinBlockText(content, ['text']));
      if (clean) messages.push({ role: 'assistant', text: clean });
    }
  }
  const title = cleanText(aiTitle || firstUser, TITLE_CHARS).replace(/\s+/g, ' ').trim();
  return { id, agent: 'claude', cwd, title, updatedAt, messageCount: messages.length, messages: newest(messages) };
}

/**
 * Parse a Codex rollout JSONL. The session_meta record holds the id and folder.
 */
export function parseCodexRollout(text: string, { id, mtime = 0, threadName = '' }: { id: string; mtime?: number; threadName?: string }): ParsedSession {
  let cwd = '';
  let firstUser = '';
  let updatedAt = mtime;
  const messages: SessionMessage[] = [];
  for (const record of parseLines(text)) {
    updatedAt = Math.max(updatedAt, timestampOf(field(record, 'timestamp')));
    const payload = field(record, 'payload');
    const payloadCwd = field(payload, 'cwd');
    if (field(record, 'type') === 'session_meta' && typeof payloadCwd === 'string') cwd ||= payloadCwd;
    if (field(record, 'type') !== 'response_item' || field(payload, 'type') !== 'message') continue;
    const role = field(payload, 'role');
    if (role !== 'user' && role !== 'assistant') continue;
    const body = joinBlockText(field(payload, 'content'), ['input_text', 'output_text']);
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
 */
export function codexThreadName(text: string, id: string): string {
  let name = '';
  for (const record of parseLines(text)) {
    const threadName = field(record, 'thread_name');
    if (field(record, 'id') === id && typeof threadName === 'string' && threadName.trim()) name = threadName;
  }
  return name;
}
