import { isQuoted, quotedRanges, type TextRange } from './fences.js';
import { normalizeTodos, sanitizeStepInfo } from './step-info.js';
import type { TodoStatus } from './types.js';

export { normalizeTodos } from './step-info.js';

/** One checklist line from a `stasiunai-plan` block. */
export interface ChecklistItem {
  text: string;
  status: TodoStatus;
}

export interface PlanBlocks {
  position: number;
  todos: ChecklistItem[] | undefined;
  ranges: TextRange[];
}

export function planStep(todos: unknown, sessionId?: string) {
  const info = sanitizeStepInfo({ op: 'todo', todos, planSessionId: sessionId });
  return { type: 'step', kind: 'plan', title: 'Rencana', detail: JSON.stringify({ todos: info?.todos }), state: 'running', info };
}

const PLAN_HEADER = /(`{3,}|~{3,})[ \t]*stasiunai-plan[ \t]*(?:\r?\n|$)/gi;
// A status update written without its fence, alone on a line: "@1x 2~".
const BARE_UPDATE = /^ {0,3}@[1-9]\d*[x~_](?:[ \t]+[1-9]\d*[x~_])*[ \t]*(?:\r?\n|$)/gim;
const PARTIAL_BARE_UPDATE = /(?:^|\n) {0,3}(@(?:[1-9]\d*[x~_][ \t]+)*(?:[1-9]\d*)?)$/;
const TODO_LINE = /^(?:[-*+]|\d+[.)])[ \t]+\[([ xX~✓✔])\][ \t]+(.+)$/;
const PARTIAL_TODO = /^(?:[-*+]|\d+[.)])(?:[ \t]+(?:\[(?:[ xX~✓✔]\]?)?)?)?$/;

function checklistItem(match: RegExpExecArray): ChecklistItem {
  const [, status, content] = match;
  return {
    text: content.trim(),
    status: /[x✓✔]/i.test(status) ? 'completed' : status === '~' ? 'in_progress' : 'pending',
  };
}

// Apply a complete status update atomically, preserving task identity and order.
function updateStatuses(line: string, previous: ChecklistItem[]): ChecklistItem[] | undefined {
  const changes = new Map<number, TodoStatus>();
  for (const token of line.slice(1).split(/\s+/)) {
    const match = /^([1-9]\d*)([x~_])$/.exec(token);
    if (!match) return;
    const index = Number(match[1]) - 1;
    if (index >= previous.length || changes.has(index)) return;
    changes.set(index, match[2] === 'x' ? 'completed' : match[2] === '~' ? 'in_progress' : 'pending');
  }
  return previous.map((item, i) => ({ ...item, status: changes.get(i) ?? item.status }));
}

/** Read checklist updates and the exact ranges to hide from Markdown. */
export function readPlanBlocks(
  text: string,
  offset = 0,
  includePartial = false,
  previousTodos: ChecklistItem[] = [],
  settled = false,
): PlanBlocks {
  const headers = new RegExp(PLAN_HEADER);
  headers.lastIndex = offset;
  let position = offset;
  let todos: ChecklistItem[] | undefined;
  const ranges: TextRange[] = [];
  const quoted = quotedRanges(text);
  const bareUpdates = new RegExp(BARE_UPDATE);
  bareUpdates.lastIndex = offset;
  let bare = bareUpdates.exec(text);
  // Apply bare updates found before `limit`, in text order with the fenced blocks.
  const readBareUpdates = (limit: number): void => {
    for (; bare && bare.index < limit; bare = bareUpdates.exec(text)) {
      const start = bare.index;
      const end = start + bare[0].length;
      if (start < (ranges[ranges.length - 1]?.[1] ?? 0) || isQuoted(quoted, start)) continue;
      const line = bare[0].trim();
      const updated = updateStatuses(line, todos ?? previousTodos);
      // A lone token such as "@2x" is ordinary text unless it matches a known checklist.
      if (!updated && !/\s/.test(line)) continue;
      ranges.push([start, end]);
      // The last line may still grow while the answer streams.
      if (!bare[0].endsWith('\n') && !settled) continue;
      todos = updated ?? todos;
      position = Math.max(position, end);
    }
  };
  let header: RegExpExecArray | null;
  while ((header = headers.exec(text))) {
    readBareUpdates(header.index);
    if (isQuoted(quoted, header.index)) continue;
    let end = header.index + header[0].length;
    const fence = header[1][0] === '~' ? '~' : '\\x60';
    // Adjacent CLI messages can put the next opening fence directly after this one.
    const closing = new RegExp('^[ \\t]*' + fence + '{' + header[1].length + ',}?'
      + '(?=(?:\\x60{3,}|~{3,})[ \\t]*stasiunai-plan\\b|(?!' + fence
      + '|[ \\t]*stasiunai-plan\\b))', 'i');
    const items: ChecklistItem[] = [];
    let delta = '';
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
      if (line.startsWith('@')) {
        delta = delta ? '@' : line;
        end += newline === -1 ? remaining.length : newline + 1;
        continue;
      }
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
    if (delta) {
      if (closed && !items.length) todos = updateStatuses(delta, todos ?? previousTodos) ?? todos;
    } else if (closed) {
      todos = items;
    } else if (interrupted && !includePartial && items.length) {
      todos = items;
    } else if (includePartial && items.length) {
      const previous: ChecklistItem[] = todos ?? previousTodos;
      // Overlay a matching prefix so an interrupted update retains the rest of the list.
      if (previous.every((item, i) => i >= items.length || item.text === items[i].text)) {
        todos = [...items, ...previous.slice(items.length)];
      }
    }
  }
  readBareUpdates(Infinity);
  if (ranges[ranges.length - 1]?.[1] !== text.length) {
    const update = includePartial ? PARTIAL_BARE_UPDATE.exec(text.slice(position)) : null;
    if (update) {
      const start = text.length - update[1].length;
      if (!isQuoted(quoted, start)) ranges.push([start, text.length]);
    }
    const partial = /(?:`{3,}|~{3,})[ \t]*([a-z-]+)$/i.exec(text.slice(position));
    if (partial) {
      const label = partial[1].toLowerCase();
      if (!isQuoted(quoted, position + partial.index) && 'stasiunai-plan'.startsWith(label) && (includePartial || label.startsWith('stasiunai-'))) {
        ranges.push([position + partial.index, text.length]);
      }
    }
  }
  return { position, todos, ranges };
}
