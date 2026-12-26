// Structured end-of-turn questions (`stasiunai-question` blocks) shared by all three adapters.
import { isQuoted, quotedRanges } from './fences.js';

const FENCE = '\x60\x60\x60';
const OPENING = `^[ \\t]*${FENCE}stasiunai-question[ \\t]*\\r?\\n`;
const CLOSING = `^[ \\t]*${FENCE}(?!\\x60)[ \\t]*$`;
const BLOCK = new RegExp(`${OPENING}([\\s\\S]*?)${CLOSING}`, 'gm');
export const MAX_OPTIONS = 8;
export const MAX_QUESTIONS = 6;
const MAX_QUESTION_LENGTH = 2_000;
// Generous so one wordy option does not turn the whole block back into raw code.
const MAX_OPTION_LENGTH = 500;
const MAX_CLOSING_LENGTH = 300;

/**
 * @typedef {{prompt: string, options: string[], multi?: boolean}} QuestionItem
 * @typedef {{prompt: string, options: string[], multi?: boolean, items?: QuestionItem[], range: [number, number]}} ParsedQuestion
 */

/**
 * Parse a single question section: question lines first, optional `Mode: multi`, then option lines.
 * @param {string} section
 * @returns {QuestionItem | null}
 */
function parseSingleQuestion(section) {
  const lines = section.split(/\r?\n/).map(line => line.trim());
  const question = [];
  const options = [];
  let multi = false;
  for (const line of lines) {
    if (!line) continue;
    if (/^(?:mode\s*:\s*multi(?:ple)?|multi(?:ple)?\s*:\s*true|pilih\s+banyak)$/i.test(line)) {
      multi = true;
      continue;
    }
    const option = (question.length ? /^(?:[-*]|\d+[.)])\s+(.+)$/ : /^[-*]\s+(.+)$/).exec(line);
    if (option) {
      options.push(option[1].trim());
      continue;
    }
    // Question text must come before the options.
    if (options.length) return null;
    const cleaned = question.length ? line : line.replace(/^\d+[.)]\s+/, '');
    question.push(cleaned.replace(/^(?:pertanyaan|question)\s*:\s*/i, ''));
  }
  const prompt = question.join('\n').trim();
  if (!prompt || prompt.length > MAX_QUESTION_LENGTH) return null;
  if (options.length > MAX_OPTIONS || options.some(item => !item || item.length > MAX_OPTION_LENGTH)) return null;
  if (new Set(options).size !== options.length) return null;
  return multi ? { prompt, options, multi: true } : { prompt, options };
}

/**
 * Parse one block body (single question or multiple questions separated by `---`).
 * @param {string} body
 * @returns {{prompt: string, options: string[], multi?: boolean, items?: QuestionItem[]} | null}
 */
export function parseQuestionBody(body) {
  const sections = body.split(/^[ \t]*---[ \t]*$/m).map(part => part.trim()).filter(Boolean);
  if (!sections.length || sections.length > MAX_QUESTIONS) return null;
  if (sections.length === 1) return parseSingleQuestion(sections[0]);
  const items = [];
  for (const section of sections) {
    const parsed = parseSingleQuestion(section);
    if (!parsed) return null;
    items.push(parsed);
  }
  return { ...items[0], items };
}

/**
 * Read the last question block in a finished turn. A trailing plan or short closing
 * is allowed. Invalid blocks stay in the text as code.
 * @param {string} text
 * @returns {ParsedQuestion | null}
 */
export function readQuestion(text) {
  if (typeof text !== 'string' || !text.includes('stasiunai-question')) return null;
  let found = null;
  const quoted = quotedRanges(text);
  for (const match of text.matchAll(BLOCK)) {
    if (isQuoted(quoted, match.index)) continue;
    const parsed = parseQuestionBody(match[1]);
    const end = match.index + match[0].length;
    found = parsed ? { ...parsed, range: /** @type {[number, number]} */ ([match.index, end]) } : null;
  }
  if (!found) return null;
  const trailing = text.slice(found.range[1]).trim();
  // A stasiunai-plan block or one short closing sentence may follow. Longer prose means the agent kept going.
  const closing = trailing.replace(/^(?:\x60\x60\x60stasiunai-plan[\s\S]*\x60\x60\x60\s*)+/, '').trim();
  if (closing.length > MAX_CLOSING_LENGTH || closing.includes('\x60\x60\x60')) return null;
  return found;
}

/**
 * The opening line may still be arriving (e.g. "```stasiunai-qu"). Hide that partial line too,
 * so it never flashes as markdown and shifts the layout. Needs three backticks to avoid prose.
 * @param {string} text
 * @returns {Array<[number, number]>}
 */
/** @returns {Array<[number, number]>} */
function partialFenceRanges(text) {
  const lineStart = text.lastIndexOf('\n') + 1;
  const tail = text.slice(lineStart);
  const trimmed = tail.trim();
  // A bare fence may open an ordinary code block, so require at least one keyword letter.
  if (trimmed.length <= FENCE.length || !trimmed.startsWith(FENCE)) return [];
  if (!`${FENCE}stasiunai-question`.startsWith(trimmed)) return [];
  if (isQuoted(quotedRanges(text), lineStart)) return [];
  return [[lineStart, text.length]];
}

/**
 * Range from the last question fence that has not closed yet to the end of the text.
 * Used while streaming so a half-written block never shows as raw markdown.
 * @param {string} text
 * @returns {Array<[number, number]>}
 */
export function pendingQuestionRanges(text) {
  if (typeof text !== 'string' || !text.includes(FENCE)) return [];
  const opening = new RegExp(OPENING, 'gm');
  let last = null;
  const quoted = quotedRanges(text);
  for (const match of text.matchAll(opening)) if (!isQuoted(quoted, match.index)) last = match;
  if (!last) return partialFenceRanges(text);
  const body = text.slice(last.index + last[0].length);
  // The last block already closed; a new one may still be starting on the final line.
  if (new RegExp(CLOSING, 'm').test(body)) return partialFenceRanges(text);
  return [[last.index, text.length]];
}

/**
 * Ranges of valid question blocks, so the chat can hide them behind the answer card.
 * @param {string} text
 * @returns {Array<[number, number]>}
 */
export function questionRanges(text) {
  const question = readQuestion(text);
  return question ? [question.range] : [];
}

/**
 * Prompt for the follow-up turn that continues the same session.
 * @param {string} question @param {string} answer
 */
export function answerPrompt(question, answer) {
  return `Jawaban pengguna atas pertanyaanmu ("${question.replace(/\s+/g, ' ').slice(0, 300)}"):\n\n${answer}`;
}
