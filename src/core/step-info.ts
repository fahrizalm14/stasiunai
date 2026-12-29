// Structured, size-capped metadata for agent steps (file edits, commands, todo lists).
// The chat uses it for summaries ("Mengedit 3 file +12 −4"), inline diffs and checklists.

import type { StepInfo, TodoStatus } from './types.js';
import { countValue, field, isList, str } from './untrusted.js';

export type { StepInfo, TodoStatus } from './types.js';

type TodoItem = NonNullable<StepInfo['todos']>[number];
type FileChange = NonNullable<StepInfo['files']>[number];
type FileOp = FileChange['op'];
type Pair = [string, string];

/** Line stats and capped diff lines of one diff. */
interface LineDiff {
  added: number;
  removed: number;
  diff: string[];
}

const MAX_DIFF_LINES = 160;
const MAX_LINE_CHARS = 400;
const MAX_LCS_CELLS = 250_000;
const OPS: ReadonlySet<string> = new Set(['read', 'edit', 'create', 'delete', 'search', 'command', 'todo']);
const FILE_OPS: ReadonlySet<string> = new Set(['edit', 'create', 'delete']);
const TODO_STATUS: ReadonlySet<string> = new Set(['pending', 'in_progress', 'completed']);

const splitLines = (text: string): string[] => (text ? text.replace(/\n$/, '').split('\n') : []);
const clip = (line: string): string => (line.length > MAX_LINE_CHARS ? `${line.slice(0, MAX_LINE_CHARS)}…` : line);

function isOp(value: unknown): value is StepInfo['op'] {
  return typeof value === 'string' && OPS.has(value);
}

function isFileOp(value: unknown): value is FileOp {
  return typeof value === 'string' && FILE_OPS.has(value);
}

function isTodoStatus(value: unknown): value is TodoStatus {
  return typeof value === 'string' && TODO_STATUS.has(value);
}

/**
 * Line diff between two snippets (LCS; falls back to remove-all/add-all when too large).
 */
export function lineDiff(before: string, after: string): LineDiff {
  const a = splitLines(before);
  const b = splitLines(after);
  let out: string[];
  if (a.length * b.length > MAX_LCS_CELLS) {
    out = [...a.map(line => `-${line}`), ...b.map(line => `+${line}`)];
  } else {
    const rows = a.length + 1;
    const cols = b.length + 1;
    const table = new Uint32Array(rows * cols);
    for (let i = a.length - 1; i >= 0; i -= 1) {
      for (let j = b.length - 1; j >= 0; j -= 1) {
        table[i * cols + j] = a[i] === b[j] ? table[(i + 1) * cols + j + 1] + 1
          : Math.max(table[(i + 1) * cols + j], table[i * cols + j + 1]);
      }
    }
    out = [];
    let i = 0;
    let j = 0;
    while (i < a.length && j < b.length) {
      if (a[i] === b[j]) { out.push(` ${a[i]}`); i += 1; j += 1; }
      else if (table[(i + 1) * cols + j] >= table[i * cols + j + 1]) out.push(`-${a[i++]}`);
      else out.push(`+${b[j++]}`);
    }
    while (i < a.length) out.push(`-${a[i++]}`);
    while (j < b.length) out.push(`+${b[j++]}`);
  }
  const added = out.filter(line => line[0] === '+').length;
  const removed = out.filter(line => line[0] === '-').length;
  return { added, removed, diff: out };
}

function capDiff(lines: string[]): string[] {
  const capped = lines.slice(0, MAX_DIFF_LINES).map(clip);
  if (lines.length > MAX_DIFF_LINES) capped.push(`@… ${lines.length - MAX_DIFF_LINES} baris lagi`);
  return capped;
}

function editInfo(path: string, pairs: Pair[], op: StepInfo['op'] = 'edit'): StepInfo {
  let added = 0;
  let removed = 0;
  const diff: string[] = [];
  pairs.forEach(([before, after], index) => {
    const result = lineDiff(before, after);
    added += result.added;
    removed += result.removed;
    if (index > 0) diff.push('@…');
    diff.push(...result.diff);
  });
  return { op, path, added, removed, diff: capDiff(diff) };
}

/**
 * Extract line stats and diff lines from a unified diff string when a CLI provides one.
 */
function parseUnifiedDiff(text: string): LineDiff | null {
  if (!text.trim()) return null;
  const lines: string[] = [];
  let added = 0;
  let removed = 0;
  for (const raw of text.replace(/\n$/, '').split('\n')) {
    if (raw.startsWith('+++') || raw.startsWith('---') || raw.startsWith('diff --git') || raw.startsWith('index ')) continue;
    if (raw.startsWith('@@')) lines.push(raw);
    else if (raw.startsWith('+')) { added += 1; lines.push(raw); }
    else if (raw.startsWith('-')) { removed += 1; lines.push(raw); }
    else if (raw.startsWith(' ')) lines.push(raw);
  }
  return lines.length ? { added, removed, diff: lines } : null;
}

/** Read the first non-nullish text-like field of a todo item, as `??` does. */
function todoText(value: unknown): unknown {
  for (const key of ['text', 'content', 'subject', 'step', 'title', 'description']) {
    const found = field(value, key);
    if (found !== undefined && found !== null) return found;
  }
  return undefined;
}

export function normalizeTodos(items: unknown, { inferCurrent = false }: { inferCurrent?: boolean } = {}): TodoItem[] | undefined {
  if (!isList(items)) return undefined;
  const todos = items.flatMap((item: unknown): TodoItem[] => {
    const value: unknown = typeof item === 'string' ? { text: item } : item;
    const text = todoText(value);
    if (typeof text !== 'string' || !text.trim()) return [];
    const rawStatus = field(value, 'status') ?? field(value, 'state') ?? '';
    const status = String(rawStatus).toLowerCase();
    const normalized: TodoStatus = field(value, 'completed') === true || /^(done|completed|complete|checked)$/.test(status)
      ? 'completed' : /^(in[_ -]?progress|running|active)$/.test(status) ? 'in_progress' : 'pending';
    const taskId = field(value, 'taskId');
    return [{ text: text.trim(), status: normalized, ...(taskId ? { taskId: String(taskId) } : {}) }];
  });
  const first = inferCurrent && !todos.some(todo => todo.status === 'in_progress')
    ? todos.find(todo => todo.status === 'pending') : undefined;
  if (first) first.status = 'in_progress';
  return todos;
}

/**
 * Claude Code tool_use input → info.
 */
export function claudeStepInfo(name: string, input: unknown): StepInfo | undefined {
  if (!input || typeof input !== 'object') return undefined;
  const path = str(field(input, 'file_path')) || str(field(input, 'notebook_path')) || str(field(input, 'path'));
  switch (name.toLowerCase()) {
    case 'edit':
      return editInfo(path, [[str(field(input, 'old_string')), str(field(input, 'new_string'))]]);
    case 'multiedit': {
      const rawEdits = field(input, 'edits');
      const edits: unknown[] = isList(rawEdits) ? rawEdits : [];
      return editInfo(path, edits.map((edit): Pair => [str(field(edit, 'old_string')), str(field(edit, 'new_string'))]));
    }
    case 'write':
      return editInfo(path, [['', str(field(input, 'content'))]], 'create');
    case 'notebookedit':
      return editInfo(path, [['', str(field(input, 'new_source'))]]);
    case 'read':
      return path ? { op: 'read', path } : undefined;
    case 'glob':
    case 'grep':
      return { op: 'search', path: str(field(input, 'pattern')) };
    case 'bash': {
      const command = field(input, 'command');
      return command ? { op: 'command', command: clip(str(command)) } : undefined;
    }
    case 'todowrite': {
      const todos = normalizeTodos(field(input, 'todos'));
      return todos ? sanitizeStepInfo({ op: 'todo', todos }) : undefined;
    }
    default:
      return undefined;
  }
}

/**
 * Codex exec JSON item → info.
 */
export function codexStepInfo(item: unknown): StepInfo | undefined {
  const type = field(item, 'type');
  switch (type) {
    case 'command_execution':
    case 'local_shell_call': {
      const command = field(item, 'command');
      return command ? { op: 'command', command: clip(str(command)) } : undefined;
    }
    case 'file_change':
    case 'patch_apply': {
      const changes = asChanges(field(item, 'changes'));
      const files: FileChange[] = changes.filter(change => str(field(change, 'path'))).map(change => {
        const kind = field(change, 'kind');
        const op: FileOp = kind === 'add' ? 'create' : kind === 'delete' ? 'delete' : 'edit';
        return { path: str(field(change, 'path')), op };
      });
      if (!files.length) return undefined;
      // Per-file counts keep multi-file patches from showing +0 −0 in summaries.
      const withPath = changes.filter(change => str(field(change, 'path')));
      const pieces = withPath.map(change => parseUnifiedDiff(str(field(change, 'diff')) || str(field(change, 'patch'))));
      let offset = 0;
      pieces.forEach((piece, index) => {
        const target = files[index];
        if (piece && target) {
          target.added = piece.added;
          target.removed = piece.removed;
          const end = offset + piece.diff.length;
          if (files.length > 1 && withPath.length === changes.length) target.diffRange = [offset, end];
          offset = end;
        }
      });
      const diffParts = changes.map(change => str(field(change, 'diff')) || str(field(change, 'patch'))).filter(Boolean);
      const rawDiff = diffParts.length ? diffParts.join('\n') : str(field(item, 'diff')) || str(field(item, 'patch'));
      const parsed = parseUnifiedDiff(rawDiff);
      return {
        op: files.length === 1 ? files[0].op : 'edit',
        path: files[0].path,
        files,
        ...(parsed ? { added: parsed.added, removed: parsed.removed, diff: capDiff(parsed.diff) } : {}),
      };
    }
    case 'todo_list':
    case 'plan': {
      // Codex todo_list may use a completion flag without an explicit in-progress item.
      const todos = normalizeTodos(field(item, 'items'), { inferCurrent: type === 'todo_list' });
      return todos ? sanitizeStepInfo({ op: 'todo', todos }) : undefined;
    }
    default:
      return undefined;
  }
}

function asChanges(value: unknown): unknown[] {
  return isList(value) ? value : [];
}

/**
 * Codex app-server (v2) item → info, by mapping it onto the exec JSON shape.
 * Change kinds arrive as `{type: 'add'|'delete'|'update'}`; an added file's `diff` may be raw
 * content, so it is dropped unless it is a unified diff (Git fills it in later).
 */
export function codexAppItemInfo(item: unknown): StepInfo | undefined {
  if (field(item, 'type') === 'commandExecution') {
    const command = field(item, 'command');
    const text = isList(command) ? command.join(' ') : str(command);
    return codexStepInfo({ type: 'command_execution', command: text });
  }
  const rawChanges = field(item, 'changes');
  if (field(item, 'type') !== 'fileChange' || !isList(rawChanges)) return undefined;
  const changes = rawChanges.map(change => {
    const kindField = field(change, 'kind');
    const kind = typeof kindField === 'string' ? kindField : str(field(kindField, 'type'));
    const diff = str(field(change, 'diff'));
    return { path: str(field(change, 'path')), kind, diff: /^@@/m.test(diff) ? diff : '' };
  });
  return codexStepInfo({ type: 'file_change', changes });
}

/**
 * Antigravity tool call → info (best effort; parameter names follow its tool schema).
 */
export function agyStepInfo(name: string, params: unknown): StepInfo | undefined {
  if (!params || typeof params !== 'object') return undefined;
  const path = str(field(params, 'TargetFile')) || str(field(params, 'AbsolutePath')) || str(field(params, 'Path'));
  const commandLine = str(field(params, 'CommandLine'));
  if (commandLine) return { op: 'command', command: clip(commandLine) };
  if (!path) return undefined;
  // Inspect only the leading tool token so filenames in display titles (e.g. "Read src/ui/editor.js")
  // cannot masquerade as edit/create/read verbs.
  const verb = name.toLowerCase().trim().split(/\s+/)[0] ?? '';
  if (!verb || /[\\/]/.test(verb)) return undefined;
  if (/(?:^|[^a-z])(?:writ(?:e|ing)|creat(?:e|ing))(?:[^a-z]|$)/.test(verb)) {
    const content = str(field(params, 'CodeContent')) || str(field(params, 'Content'));
    return editInfo(path, [['', content]], 'create');
  }
  if (/(?:^|[^a-z])(?:multi)?(?:replac(?:e|ing)|edit(?:ing)?|patch(?:ing)?)(?:[^a-z]|$)/.test(verb)) {
    const replacements = field(params, 'ReplacementChunks');
    const edits = field(params, 'Edits');
    const chunks: unknown[] = isList(replacements) ? replacements : isList(edits) ? edits : [params];
    return editInfo(path, chunks.map((chunk): Pair => [
      str(field(chunk, 'TargetContent')) || str(field(chunk, 'Target')),
      str(field(chunk, 'ReplacementContent')) || str(field(chunk, 'Replacement')),
    ]));
  }
  if (/(?:^|[^a-z])(?:view(?:ing)?|read(?:ing)?)(?:[^a-z]|$)/.test(verb)) return { op: 'read', path };
  return undefined;
}

/**
 * Keep only well-formed info (it comes back from the store as untrusted JSON).
 */
export function sanitizeStepInfo(value: unknown): StepInfo | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const op = field(value, 'op');
  if (!isOp(op)) return undefined;
  const info: StepInfo = { op };
  const path = str(field(value, 'path'));
  if (path) info.path = path;
  const added = countValue(field(value, 'added'));
  if (added !== undefined) info.added = added;
  const removed = countValue(field(value, 'removed'));
  if (removed !== undefined) info.removed = removed;
  const diff = field(value, 'diff');
  if (isList(diff)) {
    info.diff = diff.filter((line): line is string => typeof line === 'string')
      .slice(0, MAX_DIFF_LINES + 1).map(clip);
  }
  const command = str(field(value, 'command'));
  if (command) info.command = clip(command);
  const createdPullRequest = str(field(value, 'createdPullRequest'));
  if (op === 'command' && createdPullRequest) info.createdPullRequest = clip(createdPullRequest);
  const files = field(value, 'files');
  if (isList(files)) info.files = files.flatMap((file): FileChange[] => sanitizeFile(file));
  const todos = field(value, 'todos');
  if (isList(todos)) info.todos = todos.flatMap((todo): TodoItem[] => sanitizeTodo(todo)).slice(0, 100);
  const planSessionId = str(field(value, 'planSessionId'));
  if (planSessionId) info.planSessionId = clip(planSessionId);
  if (field(value, 'fallback') === true) info.fallback = true;
  return info;
}

function sanitizeFile(file: unknown): FileChange[] {
  const path = str(field(file, 'path'));
  const op = field(file, 'op');
  if (!path || !isFileOp(op)) return [];
  const added = countValue(field(file, 'added'));
  const removed = countValue(field(file, 'removed'));
  const range = field(file, 'diffRange');
  const start = isList(range) && range.length === 2 ? range[0] : undefined;
  const end = isList(range) && range.length === 2 ? range[1] : undefined;
  return [{
    path,
    op,
    ...(added !== undefined ? { added } : {}),
    ...(removed !== undefined ? { removed } : {}),
    ...(typeof start === 'number' && Number.isSafeInteger(start) && start >= 0
      && typeof end === 'number' && Number.isSafeInteger(end) && end > start ? { diffRange: [start, end] } : {}),
  }];
}

function sanitizeTodo(todo: unknown): TodoItem[] {
  const text = str(field(todo, 'text'));
  const status = field(todo, 'status');
  if (!text || !isTodoStatus(status)) return [];
  const taskId = str(field(todo, 'taskId'));
  return [{ text: clip(text), status, ...(taskId ? { taskId: clip(taskId) } : {}) }];
}
