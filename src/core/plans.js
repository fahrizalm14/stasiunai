import { normalizeTodos, sanitizeStepInfo } from './step-info.js';

export { normalizeTodos } from './step-info.js';

export function planStep(todos, sessionId) {
  const info = sanitizeStepInfo({ op: 'todo', todos, planSessionId: sessionId });
  return { type: 'step', kind: 'plan', title: 'Rencana', detail: JSON.stringify({ todos: info.todos }), state: 'running', info };
}

function parseChecklist(body) {
  const lines = body.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const parsed = lines.map(line => /^- \[([ xX~])\]\s+(.+)$/.exec(line));
  if (parsed.some(item => !item)) return undefined;
  return normalizeTodos(parsed.map(([, status, content]) => ({
    text: content, status: status.toLowerCase() === 'x' ? 'completed' : status === '~' ? 'in_progress' : 'pending',
  })));
}

/** Parse complete, explicitly marked checklist blocks from streamed assistant text. */
export function readPlanBlocks(text, offset = 0, includePartial = false, previousTodos = []) {
  // Some CLI streams concatenate adjacent assistant blocks without a newline.
  const blocks = /(?<!\x60)\x60\x60\x60stasiunai-plan[ \t]*\r?\n([\s\S]*?)^\x60\x60\x60(?!\x60)/gm;
  blocks.lastIndex = offset;
  let position = offset;
  let todos;
  const ranges = [];
  for (const match of text.matchAll(blocks)) {
    position = match.index + match[0].length;
    const complete = parseChecklist(match[1]);
    if (!complete) continue;
    ranges.push([match.index, position]);
    todos = complete;
  }
  if (includePartial) {
    const tail = text.slice(position);
    const opening = /(?<!\x60)\x60\x60\x60stasiunai-plan[ \t]*\r?\n/.exec(tail);
    if (opening) {
      // Only consume complete lines: the final line may still be streaming.
      const body = tail.slice(opening.index + opening[0].length);
      const partial = parseChecklist(body.slice(0, body.lastIndexOf('\n') + 1));
      const previous = todos ?? previousTodos;
      // Only overlay a matching prefix. Renames, reordering and removals need a closed block.
      if (partial?.length && previous.every((item, i) => i >= partial.length || item.text === partial[i].text)) {
        todos = [...partial, ...previous.slice(partial.length)];
      }
    }
  }
  return { position, todos, ranges };
}
