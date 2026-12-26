import { isQuoted, quotedRanges } from './fences.js';
import { normalizeTodos, sanitizeStepInfo } from './step-info.js';

export { normalizeTodos } from './step-info.js';

export function planStep(todos, sessionId) {
  const info = sanitizeStepInfo({ op: 'todo', todos, planSessionId: sessionId });
  return { type: 'step', kind: 'plan', title: 'Rencana', detail: JSON.stringify({ todos: info.todos }), state: 'running', info };
}

const PLAN_HEADER = /(`{3,}|~{3,})[ \t]*stasiunai-plan[ \t]*(?:\r?\n|$)/gi;
const TODO_LINE = /^(?:[-*+]|\d+[.)])[ \t]+\[([ xX~✓✔])\][ \t]+(.+)$/;
const PARTIAL_TODO = /^(?:[-*+]|\d+[.)])(?:[ \t]+(?:\[(?:[ xX~✓✔]\]?)?)?)?$/;

function checklistItem(match) {
  const [, status, content] = match;
  return {
    text: content.trim(),
    status: /[x✓✔]/i.test(status) ? 'completed' : status === '~' ? 'in_progress' : 'pending',
  };
}

/** Read checklist updates and the exact ranges to hide from Markdown. */
export function readPlanBlocks(text, offset = 0, includePartial = false, previousTodos = [], settled = false) {
  const headers = new RegExp(PLAN_HEADER);
  headers.lastIndex = offset;
  let position = offset;
  let todos;
  const ranges = [];
  const quoted = quotedRanges(text);
  let header;
  while ((header = headers.exec(text))) {
    if (isQuoted(quoted, header.index)) continue;
    let end = header.index + header[0].length;
    const fence = header[1][0] === '~' ? '~' : '\\x60';
    // Adjacent CLI messages can put the next opening fence directly after this one.
    const closing = new RegExp('^[ \\t]*' + fence + '{' + header[1].length + ',}?'
      + '(?=(?:\\x60{3,}|~{3,})[ \\t]*stasiunai-plan\\b|(?!' + fence
      + '|[ \\t]*stasiunai-plan\\b))', 'i');
    const items = [];
    let closed = false;
    let interrupted = false;
    while (end < text.length) {
      const remaining = text.slice(end);
      const close = closing.exec(remaining);
      if (close) {
        end += close[0].length;
        closed = true;
        break;
      }
      const newline = remaining.indexOf('\n');
      const line = (newline === -1 ? remaining : remaining.slice(0, newline)).trim();
      const item = TODO_LINE.exec(line);
      if (line && !item && !(newline === -1 && (PARTIAL_TODO.test(line) || /^[`~]+$/.test(line)))) {
        const nextFence = /^[ \t]*(?:`{3,}|~{3,})[^\n]*/m.exec(remaining);
        if (nextFence && /^[ \t]*[`~]+[ \t]*\r?$/.test(nextFence[0]) && closing.test(nextFence[0])) {
          // A closed control block is hidden even if the model included invalid lines.
          end += nextFence.index + nextFence[0].length;
        }
        // Recover from a missing closing fence without swallowing the answer.
        interrupted = true;
        break;
      }
      if (item && (newline !== -1 || settled)) items.push(checklistItem(item));
      end += newline === -1 ? remaining.length : newline + 1;
    }
    ranges.push([header.index, end]);
    if (closed || interrupted) {
      position = end;
      headers.lastIndex = end;
    }
    if (closed) {
      todos = items;
    } else if (interrupted && !includePartial && items.length) {
      todos = items;
    } else if (includePartial && items.length) {
      const previous = todos ?? previousTodos;
      // Overlay a matching prefix so an interrupted update retains the rest of the list.
      if (previous.every((item, i) => i >= items.length || item.text === items[i].text)) {
        todos = [...items, ...previous.slice(items.length)];
      }
    }
  }
  if (ranges.at(-1)?.[1] !== text.length) {
    const partial = /(?:`{3,}|~{3,})[ \t]*([a-z-]+)$/i.exec(text.slice(position));
    const label = partial?.[1].toLowerCase();
    if (label && !isQuoted(quoted, position + partial.index) && 'stasiunai-plan'.startsWith(label) && (includePartial || label.startsWith('stasiunai-'))) {
      ranges.push([position + partial.index, text.length]);
    }
  }
  return { position, todos, ranges };
}
