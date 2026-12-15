// Structured end-of-turn questions (`stasiunai-question` blocks) shared by all three adapters.

const FENCE = '\x60\x60\x60';
const BLOCK = new RegExp(`(?<!\\x60)${FENCE}stasiunai-question[ \\t]*\\r?\\n([\\s\\S]*?)^${FENCE}(?!\\x60)[ \\t]*$`, 'gm');
export const MAX_OPTIONS = 8;
export const MAX_QUESTIONS = 6;
const MAX_QUESTION_LENGTH = 2_000;
const MAX_OPTION_LENGTH = 200;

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
    if (!options.length && /^(?:mode\s*:\s*multi(?:ple)?|multi(?:ple)?\s*:\s*true|pilih\s+banyak)$/i.test(line)) {
      multi = true;
      continue;
    }
    const option = /^(?:[-*]|\d+[.)])\s+(.+)$/.exec(line);
    if (option) {
      options.push(option[1].trim());
      continue;
    }
    // Question text must come before the options.
    if (options.length) return null;
    question.push(line.replace(/^(?:pertanyaan|question)\s*:\s*/i, ''));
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
 * Read the question asked at the end of a finished turn. Only the last valid block counts,
 * and only when no other prose follows it. Invalid blocks stay in the text as code.
 * @param {string} text
 * @returns {ParsedQuestion | null}
 */
export function readQuestion(text) {
  if (typeof text !== 'string' || !text.includes('stasiunai-question')) return null;
  let found = null;
  for (const match of text.matchAll(BLOCK)) {
    const parsed = parseQuestionBody(match[1]);
    const end = match.index + match[0].length;
    found = parsed ? { ...parsed, range: /** @type {[number, number]} */ ([match.index, end]) } : null;
  }
  if (!found) return null;
  const trailing = text.slice(found.range[1]).trim();
  // A stasiunai-plan block may follow; any other prose means the agent kept going.
  if (trailing && !/^(?:\x60\x60\x60stasiunai-plan[\s\S]*\x60\x60\x60\s*)+$/.test(trailing)) return null;
  return found;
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
