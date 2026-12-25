// Structured, size-capped metadata for agent steps (file edits, commands, todo lists).
// The chat uses it for summaries ("Mengedit 3 file +12 −4"), inline diffs and checklists.

/**
 * @typedef {'pending'|'in_progress'|'completed'} TodoStatus
 * @typedef {Object} StepInfo
 * @property {'read'|'edit'|'create'|'delete'|'search'|'command'|'todo'} op
 * @property {string} [path]
 * @property {number} [added]
 * @property {number} [removed]
 * @property {string[]} [diff] Lines prefixed with '+', '-', ' ' or '@'.
 * @property {string} [command]
 * @property {{path: string, op: 'edit'|'create'|'delete', added?: number, removed?: number}[]} [files]
 * @property {{text: string, status: TodoStatus, taskId?: string}[]} [todos]
 * @property {string} [planSessionId]
 * @property {string} [inputId] Queued message this input step delivered.
 * @property {boolean} [fallback]
 */

const MAX_DIFF_LINES = 160;
const MAX_LINE_CHARS = 400;
const MAX_LCS_CELLS = 250_000;
const OPS = new Set(['read', 'edit', 'create', 'delete', 'search', 'command', 'todo']);
const FILE_OPS = new Set(['edit', 'create', 'delete']);
const TODO_STATUS = new Set(['pending', 'in_progress', 'completed']);

const str = value => (typeof value === 'string' ? value : '');
const splitLines = text => (text ? text.replace(/\n$/, '').split('\n') : []);
const clip = line => (line.length > MAX_LINE_CHARS ? `${line.slice(0, MAX_LINE_CHARS)}…` : line);

/**
 * Line diff between two snippets (LCS; falls back to remove-all/add-all when too large).
 * @param {string} before
 * @param {string} after
 * @returns {{added: number, removed: number, diff: string[]}}
 */
export function lineDiff(before, after) {
  const a = splitLines(before);
  const b = splitLines(after);
  /** @type {string[]} */
  let out;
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

function capDiff(lines) {
  const capped = lines.slice(0, MAX_DIFF_LINES).map(clip);
  if (lines.length > MAX_DIFF_LINES) capped.push(`@… ${lines.length - MAX_DIFF_LINES} baris lagi`);
  return capped;
}

/** @param {string} path @param {string[][]} pairs @param {StepInfo['op']} [op]
 * @returns {StepInfo} */
function editInfo(path, pairs, op = 'edit') {
  let added = 0;
  let removed = 0;
  const diff = [];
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
 * Extract line stats and capped diff lines from a unified diff string when a CLI provides one.
 * @param {string} text
 * @returns {{added: number, removed: number, diff: string[]} | null}
 */
function parseUnifiedDiff(text) {
  if (typeof text !== 'string' || !text.trim()) return null;
  const lines = [];
  let added = 0;
  let removed = 0;
  for (const raw of text.replace(/\n$/, '').split('\n')) {
    if (raw.startsWith('+++') || raw.startsWith('---') || raw.startsWith('diff --git') || raw.startsWith('index ')) continue;
    if (raw.startsWith('@@')) lines.push(raw);
    else if (raw.startsWith('+')) { added += 1; lines.push(raw); }
    else if (raw.startsWith('-')) { removed += 1; lines.push(raw); }
    else if (raw.startsWith(' ')) lines.push(raw);
  }
  return lines.length ? { added, removed, diff: capDiff(lines) } : null;
}

export function normalizeTodos(items, { inferCurrent = false } = {}) {
  if (!Array.isArray(items)) return undefined;
  const todos = items.flatMap(item => {
    const value = typeof item === 'string' ? { text: item } : item;
    const text = value?.text ?? value?.content ?? value?.subject ?? value?.step ?? value?.title ?? value?.description;
    if (typeof text !== 'string' || !text.trim()) return [];
    const status = String(value.status ?? value.state ?? '').toLowerCase();
    const normalized = value.completed === true || /^(done|completed|complete|checked)$/.test(status)
      ? 'completed' : /^(in[_ -]?progress|running|active)$/.test(status) ? 'in_progress' : 'pending';
    return [{ text: text.trim(), status: normalized, ...(value.taskId ? { taskId: String(value.taskId) } : {}) }];
  });
  const first = inferCurrent && !todos.some(todo => todo.status === 'in_progress')
    ? todos.find(todo => todo.status === 'pending') : null;
  if (first) first.status = 'in_progress';
  return todos;
}

/**
 * Claude Code tool_use input → info.
 * @param {string} name
 * @param {any} input
 * @returns {StepInfo | undefined}
 */
export function claudeStepInfo(name, input) {
  if (!input || typeof input !== 'object') return undefined;
  const path = str(input.file_path) || str(input.notebook_path) || str(input.path);
  switch (name.toLowerCase()) {
    case 'edit':
      return editInfo(path, [[str(input.old_string), str(input.new_string)]]);
    case 'multiedit':
      return editInfo(path, (Array.isArray(input.edits) ? input.edits : [])
        .map(edit => [str(edit?.old_string), str(edit?.new_string)]));
    case 'write':
      return editInfo(path, [['', str(input.content)]], 'create');
    case 'notebookedit':
      return editInfo(path, [['', str(input.new_source)]]);
    case 'read':
      return path ? { op: 'read', path } : undefined;
    case 'glob':
    case 'grep':
      return { op: 'search', path: str(input.pattern) };
    case 'bash':
      return input.command ? { op: 'command', command: clip(str(input.command)) } : undefined;
    case 'todowrite': {
      const todos = normalizeTodos(input.todos);
      return todos ? sanitizeStepInfo({ op: 'todo', todos }) : undefined;
    }
    default:
      return undefined;
  }
}

/**
 * Codex exec JSON item → info.
 * @param {any} item
 * @returns {StepInfo | undefined}
 */
export function codexStepInfo(item) {
  switch (item?.type) {
    case 'command_execution':
    case 'local_shell_call':
      return item.command ? { op: 'command', command: clip(str(item.command)) } : undefined;
    case 'file_change':
    case 'patch_apply': {
      const changes = Array.isArray(item.changes) ? item.changes : [];
      const files = changes.filter(change => str(change?.path)).map(change => ({
        path: change.path,
        op: /** @type {'edit'|'create'|'delete'} */ (change.kind === 'add' ? 'create'
          : change.kind === 'delete' ? 'delete' : 'edit'),
      }));
      if (!files.length) return undefined;
      // Per-file counts keep multi-file patches from showing +0 −0 in summaries.
      const withPath = changes.filter(change => str(change?.path));
      const pieces = withPath.map(change => parseUnifiedDiff(str(change?.diff) || str(change?.patch)));
      pieces.forEach((piece, index) => {
        if (piece) Object.assign(files[index], { added: piece.added, removed: piece.removed });
      });
      const diffParts = changes.map(change => str(change?.diff) || str(change?.patch)).filter(Boolean);
      const rawDiff = diffParts.length ? diffParts.join('\n') : str(item.diff) || str(item.patch);
      const parsed = parseUnifiedDiff(rawDiff);
      return {
        op: files.length === 1 ? files[0].op : 'edit',
        path: files[0].path,
        files,
        ...(parsed ? { added: parsed.added, removed: parsed.removed, diff: parsed.diff } : {}),
      };
    }
    case 'todo_list':
    case 'plan': {
      // Codex todo_list may use a completion flag without an explicit in-progress item.
      const todos = normalizeTodos(item.items, { inferCurrent: item.type === 'todo_list' });
      return todos ? sanitizeStepInfo({ op: 'todo', todos }) : undefined;
    }
    default:
      return undefined;
  }
}

/**
 * Codex app-server (v2) item → info, by mapping it onto the exec JSON shape.
 * Change kinds arrive as `{type: 'add'|'delete'|'update'}`; an added file's `diff` may be raw
 * content, so it is dropped unless it is a unified diff (Git fills it in later).
 * @param {any} item
 * @returns {StepInfo | undefined}
 */
export function codexAppItemInfo(item) {
  if (item?.type === 'commandExecution') {
    const command = Array.isArray(item.command) ? item.command.join(' ') : str(item.command);
    return codexStepInfo({ type: 'command_execution', command });
  }
  if (item?.type !== 'fileChange' || !Array.isArray(item.changes)) return undefined;
  const changes = item.changes.map(change => {
    const kind = typeof change?.kind === 'string' ? change.kind : str(change?.kind?.type);
    const diff = str(change?.diff);
    return { path: str(change?.path), kind, diff: /^@@/m.test(diff) ? diff : '' };
  });
  return codexStepInfo({ type: 'file_change', changes });
}

/**
 * Antigravity tool call → info (best effort; parameter names follow its tool schema).
 * @param {string} name
 * @param {any} params
 * @returns {StepInfo | undefined}
 */
export function agyStepInfo(name, params) {
  if (!params || typeof params !== 'object') return undefined;
  const path = str(params.TargetFile) || str(params.AbsolutePath) || str(params.Path);
  if (str(params.CommandLine)) return { op: 'command', command: clip(params.CommandLine) };
  if (!path) return undefined;
  // Inspect only the leading tool token so filenames in display titles (e.g. "Read src/ui/editor.js")
  // cannot masquerade as edit/create/read verbs.
  const verb = str(name).toLowerCase().trim().split(/\s+/)[0] ?? '';
  if (!verb || /[\\/]/.test(verb)) return undefined;
  if (/(?:^|[^a-z])(?:writ(?:e|ing)|creat(?:e|ing))(?:[^a-z]|$)/.test(verb)) {
    const content = str(params.CodeContent) || str(params.Content);
    return editInfo(path, [['', content]], 'create');
  }
  if (/(?:^|[^a-z])(?:multi)?(?:replac(?:e|ing)|edit(?:ing)?|patch(?:ing)?)(?:[^a-z]|$)/.test(verb)) {
    const chunks = Array.isArray(params.ReplacementChunks) ? params.ReplacementChunks
      : Array.isArray(params.Edits) ? params.Edits : [params];
    return editInfo(path, chunks.map(chunk => [
      str(chunk?.TargetContent) || str(chunk?.Target),
      str(chunk?.ReplacementContent) || str(chunk?.Replacement),
    ]));
  }
  if (/(?:^|[^a-z])(?:view(?:ing)?|read(?:ing)?)(?:[^a-z]|$)/.test(verb)) return { op: 'read', path };
  return undefined;
}

/**
 * Keep only well-formed info (it comes back from the store as untrusted JSON).
 * @param {unknown} value
 * @returns {StepInfo | undefined}
 */
export function sanitizeStepInfo(value) {
  if (!value || typeof value !== 'object') return undefined;
  const raw = /** @type {Record<string, any>} */ (value);
  if (!OPS.has(raw.op)) return undefined;
  /** @type {StepInfo} */
  const info = { op: raw.op };
  if (str(raw.path)) info.path = raw.path;
  if (Number.isSafeInteger(raw.added) && raw.added >= 0) info.added = raw.added;
  if (Number.isSafeInteger(raw.removed) && raw.removed >= 0) info.removed = raw.removed;
  if (Array.isArray(raw.diff)) {
    info.diff = raw.diff.filter(line => typeof line === 'string').slice(0, MAX_DIFF_LINES + 1).map(clip);
  }
  if (str(raw.command)) info.command = clip(raw.command);
  if (Array.isArray(raw.files)) {
    info.files = raw.files.filter(file => str(file?.path) && FILE_OPS.has(file.op))
      .map(file => ({ path: file.path, op: file.op,
        ...(Number.isSafeInteger(file.added) && file.added >= 0 ? { added: file.added } : {}),
        ...(Number.isSafeInteger(file.removed) && file.removed >= 0 ? { removed: file.removed } : {}) }));
  }
  if (Array.isArray(raw.todos)) {
    info.todos = raw.todos.filter(todo => str(todo?.text) && TODO_STATUS.has(todo.status)).slice(0, 100)
      .map(todo => ({ text: clip(todo.text), status: todo.status, ...(str(todo.taskId) ? { taskId: clip(todo.taskId) } : {}) }));
  }
  if (str(raw.planSessionId)) info.planSessionId = clip(raw.planSessionId);
  if (raw.fallback === true) info.fallback = true;
  return info;
}
