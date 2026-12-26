import { planPermissionRange } from './permission-block.js';
import { containsSecret } from './memory/secrets.js';

export const MEMORY_ACTION_INSTRUCTION = 'Only on explicit request, end with fenced stasiunai-memory JSON {action,scope,target?,text?}. '
  + 'Use add/edit/remove, session/project/global, exact name or text for target, text for add/edit (max 500 chars each). Clarify ambiguity. Await app confirmation.';

export const PLAN_DOCUMENT_INSTRUCTION = 'Only if asked to save a plan document, end with its Markdown in a fenced '
  + 'stasiunai-plan-document block. The app saves plan.md. Use a longer fence if the document contains code fences.';

const PROTOCOL_KINDS = ['stasiunai-memory', 'stasiunai-plan-document', 'stasiunai-skill', 'stasiunai-permission'];
const PROTOCOL_KIND_RE = /^stasiunai-(?:memory|plan-document|skill|permission)$/;
const ACTION_KIND_RE = /^stasiunai-(?:memory|plan-document)$/;
const TRAILING_PROTOCOL_RE = /^(?:(`{3,}|~{3,})stasiunai-(?:plan|permission)[ \t]*\r?\n[\s\S]*?\r?\n\1[ \t]*(?:\r?\n|$)\s*)*$/;

/**
 * Scan top-level fenced blocks (ignoring nested fences) for protocol blocks.
 * @param {string} text
 * @param {number} [limit]
 */
function scanProtocolFences(text, limit = text.length) {
  const blocks = [];
  let offset = 0;
  let fence = null;
  let lastLineOffset = 0;
  let lastLine = '';
  for (const line of text.slice(0, limit).split('\n')) {
    lastLineOffset = offset;
    lastLine = line;
    const trimmedEnd = line.trimEnd();
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(trimmedEnd);
    if (marker && !fence) {
      fence = {
        marker: marker[1],
        kind: marker[2].trim(),
        start: offset,
        body: offset + line.length + 1,
      };
    } else if (marker && fence && marker[1].startsWith(fence.marker) && !marker[2].trim()) {
      const end = Math.min(limit, offset + line.length + 1);
      if (PROTOCOL_KIND_RE.test(fence.kind)) {
        blocks.push({
          kind: fence.kind,
          start: fence.start,
          end,
          body: text.slice(fence.body, offset).trim(),
        });
      }
      fence = null;
    }
    offset += line.length + 1;
  }
  return { blocks, openFence: fence, lastLineOffset, lastLine };
}

/**
 * Ranges to hide while a turn streams: protocol blocks that may still become a card, i.e. closing
 * blocks, unclosed ones and partial opening lines. A settled turn hides only what a card replaces,
 * so a block that is quoted or followed by prose stays readable.
 * @param {string} text
 * @returns {[number, number][]}
 */
export function chatActionRanges(text) {
  if (typeof text !== 'string' || !/[`~]{3}/.test(text)) return [];
  const { blocks, openFence, lastLineOffset } = scanProtocolFences(text);
  /** @type {[number, number][]} */
  const ranges = blocks.filter(block => {
    const trailing = text.slice(block.end).trim();
    return !trailing || TRAILING_PROTOCOL_RE.test(trailing);
  }).map(block => [block.start, block.end]);
  if (openFence && (PROTOCOL_KIND_RE.test(openFence.kind)
    || (openFence.start === lastLineOffset && openFence.kind.length >= 3
      && PROTOCOL_KINDS.some(kind => kind.startsWith(openFence.kind))))) {
    ranges.push([openFence.start, text.length]);
  }
  return ranges;
}

/** Recognize a complete final action outside other Markdown fences. */
export function readChatAction(text, partial = false) {
  if (!text.includes('stasiunai-')) return null;
  const limit = planPermissionRange(text)?.[0] ?? text.length;
  const { blocks, openFence } = scanProtocolFences(text, limit);
  const last = blocks.findLast(block => ACTION_KIND_RE.test(block.kind));
  if (last) {
    const trailing = text.slice(last.end, limit).trim();
    if (!trailing || TRAILING_PROTOCOL_RE.test(trailing)) {
      return { kind: last.kind, start: last.start, body: last.body };
    }
  }
  return partial && openFence && ACTION_KIND_RE.test(openFence.kind)
    ? { kind: openFence.kind, start: openFence.start, body: '' } : null;
}

/**
 * Recognize a final `stasiunai-skill` fenced block (supporting 3+ backticks or tildes).
 * @param {string} text
 * @returns {{ start: number, body: string } | null}
 */
export function readSkillBlock(text) {
  if (typeof text !== 'string' || !text.includes('stasiunai-skill')) return null;
  const { blocks } = scanProtocolFences(text);
  const last = blocks.findLast(block => block.kind === 'stasiunai-skill');
  if (!last) return null;
  const trailing = text.slice(last.end).trim();
  if (trailing && !TRAILING_PROTOCOL_RE.test(trailing)) return null;
  return { start: last.start, body: last.body };
}

export function parseMemoryRequest(body) {
  const invalid = 'Permintaan memori ditolak: format tidak valid.';
  const tooLong = 'Permintaan memori ditolak: teks melebihi 500 karakter. Minta agen meringkasnya.';
  if (body.length > 2400) throw new Error(tooLong);
  let request;
  try { request = JSON.parse(body); } catch { throw new Error(invalid); }
  const { action, scope, target, text } = request ?? {};
  if (!['add', 'edit', 'remove'].includes(action) || !['session', 'project', 'global'].includes(scope)) {
    throw new Error(invalid);
  }
  const check = value => {
    if (typeof value !== 'string' || !value.trim()) throw new Error(invalid);
    if (value.length > 500) throw new Error(tooLong);
    if (containsSecret(value)) throw new Error('Permintaan memori ditolak: teks memuat data sensitif.');
    return value.trim();
  };
  return { action, scope, ...(action === 'add' ? {} : { target: check(target) }),
    ...(action === 'remove' ? {} : { text: check(text) }) };
}
