import { normalizeTodos, sanitizeStepInfo } from './step-info.js';

export { normalizeTodos } from './step-info.js';

export function planStep(todos, sessionId) {
  const info = sanitizeStepInfo({ op: 'todo', todos, planSessionId: sessionId });
  return { type: 'step', kind: 'plan', title: 'Rencana', detail: JSON.stringify({ todos: info.todos }), state: 'running', info };
}

/** Parse complete, explicitly marked checklist blocks from streamed assistant text. */
export function readPlanBlocks(text, offset = 0, includePartial = false) {
  // Some CLI streams concatenate adjacent assistant blocks without a newline.
  const blocks = /(?<!\x60)\x60\x60\x60stasiunai-plan[ \t]*\r?\n([\s\S]*?)^\x60\x60\x60(?!\x60)/gm;
  blocks.lastIndex = offset;
  let position = offset;
  let todos;
  const ranges = [];
  for (const match of text.matchAll(blocks)) {
    position = match.index + match[0].length;
    const lines = match[1].split(/\r?\n/).map(line => line.trim()).filter(Boolean);
    const parsed = lines.map(line => /^- \[([ xX~])\]\s+(.+)$/.exec(line));
    if (parsed.some(item => !item)) continue;
    ranges.push([match.index, position]);
    todos = normalizeTodos(parsed.map(([, status, content]) => ({
      text: content, status: status.toLowerCase() === 'x' ? 'completed' : status === '~' ? 'in_progress' : 'pending',
    })));
  }
  if (includePartial) {
    const tail = text.slice(position);
    const opening = /(?<!\x60)\x60\x60\x60stasiunai-plan[ \t]*\r?\n/.exec(tail);
    if (opening) {
      // Only consume complete lines: the final line may still be streaming.
      const body = tail.slice(opening.index + opening[0].length);
      const lines = body.split(/\r?\n/).slice(0, -1).map(line => line.trim()).filter(Boolean);
      const parsed = lines.map(line => /^- \[([ xX~])\]\s+(.+)$/.exec(line));
      if (parsed.length && parsed.every(Boolean)) {
        todos = normalizeTodos(parsed.map(([, status, content]) => ({
          text: content, status: status.toLowerCase() === 'x' ? 'completed' : status === '~' ? 'in_progress' : 'pending',
        })));
      }
    }
  }
  return { position, todos, ranges };
}
