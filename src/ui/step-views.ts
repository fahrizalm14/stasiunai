import { createUiButton } from './primitives.js';
// DOM pieces for rich agent steps: +/− stats, inline diffs, command blocks and the todo checklist.
// All agent data goes in through textContent only.
import purify from 'dompurify';
import hljs from 'highlight.js';
import { outputMode, renderCodeOutput } from './code-output.js';
import { shellCommand } from './step-activity.js';
import type { TodoStatus } from '../core/types.js';

const COMMAND_PREVIEW_LINES = 4;
const OUTPUT_PREVIEW_LINES = 6;

const LANGUAGES: Record<string, string> = {
  js: 'javascript', mjs: 'javascript', cjs: 'javascript', jsx: 'javascript',
  ts: 'typescript', tsx: 'typescript', mts: 'typescript', cts: 'typescript',
  py: 'python', rb: 'ruby', php: 'php', java: 'java', kt: 'kotlin', swift: 'swift',
  go: 'go', rs: 'rust', c: 'c', h: 'c', cc: 'cpp', cpp: 'cpp', hpp: 'cpp', cs: 'csharp',
  css: 'css', scss: 'scss', less: 'less', html: 'xml', htm: 'xml', svg: 'xml', xml: 'xml',
  json: 'json', md: 'markdown', sh: 'bash', bash: 'bash', zsh: 'bash',
  sql: 'sql', yml: 'yaml', yaml: 'yaml', toml: 'ini', ini: 'ini',
};

/** A collapsible block: `update` replaces the full text and shows a "show all" button past the preview. */
interface Collapsible {
  el: HTMLElement;
  update: (text: string) => void;
}

/**
 * highlight.js language for a file path, or '' when unknown.
 * @param path
 */
export function languageForPath(path = ''): string {
  const ext = path.split('/').pop()?.split('.').slice(1).pop()?.toLowerCase() ?? '';
  return Object.hasOwn(LANGUAGES, ext) ? LANGUAGES[ext] : '';
}

/**
 * Fill an element with syntax-coloured code. highlight.js output only reaches the DOM after
 * DOMPurify keeps nothing but <span class>; without either library the text stays plain.
 * @param el
 * @param text
 * @param language
 */
export function highlightInto(el: HTMLElement, text: string, language: string): void {
  if (language && text && hljs?.getLanguage?.(language) && purify?.sanitize) {
    try {
      const html = hljs.highlight(text, { language, ignoreIllegals: true }).value;
      const fragment = purify.sanitize(html, {
        ALLOWED_TAGS: ['span'], ALLOWED_ATTR: ['class'], RETURN_DOM_FRAGMENT: true,
      }) as unknown as DocumentFragment | null;
      if (fragment?.nodeType === 11) {
        el.replaceChildren(fragment);
        return;
      }
    } catch {
      // Fall through to plain text.
    }
  }
  el.textContent = text;
}

/**
 * "+12 −4" badge; parts with zero are omitted.
 * @param added
 * @param removed
 * @param prefix Optional status letter (A = added, D = deleted).
 */
export function createStats(added: number, removed: number, prefix = ''): HTMLElement {
  const el = document.createElement('span');
  el.className = 'step-stats';
  updateStats(el, added, removed, prefix);
  return el;
}

export function updateStats(el: HTMLElement, added: number, removed: number, prefix = ''): void {
  el.replaceChildren();
  if (prefix) {
    const tag = document.createElement('span');
    tag.className = `step-stats-tag ${prefix === 'D' ? 'is-del' : 'is-add'}`;
    tag.textContent = prefix;
    el.append(tag);
  }
  if (added) {
    const plus = document.createElement('span');
    plus.className = 'is-add';
    plus.textContent = `+${added}`;
    el.append(plus);
  }
  if (removed) {
    const minus = document.createElement('span');
    minus.className = 'is-del';
    minus.textContent = `−${removed}`;
    el.append(minus);
  }
  el.hidden = !prefix && !added && !removed;
}

/**
 * Inline diff for a file step.
 * @param lines Lines prefixed with '+', '-', ' ' or '@'.
 * @param path File path, used to pick the syntax colouring.
 */
export function createDiffView(lines: string[], path?: string): HTMLElement {
  const language = languageForPath(path);
  const el = document.createElement('div');
  el.className = 'step-diff';
  el.tabIndex = 0;
  el.setAttribute('aria-label', 'Perubahan file');
  const rows = document.createElement('div');
  rows.className = 'step-diff-rows';
  for (const line of lines) {
    const sign = line[0];
    const row = document.createElement('div');
    row.className = sign === '+' ? 'step-diff-line is-add' : sign === '-' ? 'step-diff-line is-del'
      : sign === '@' ? 'step-diff-line is-gap' : 'step-diff-line';
    const mark = document.createElement('span');
    mark.className = 'step-diff-sign';
    mark.textContent = sign === '+' || sign === '-' ? sign : '';
    const code = document.createElement('span');
    code.className = 'step-diff-code';
    // Per line so no colour span crosses a row; multi-line strings may colour imperfectly.
    if (sign === '@') code.textContent = line.slice(1) || '…';
    else highlightInto(code, line.slice(1), language);
    row.append(mark, code);
    rows.append(row);
  }
  el.append(rows);
  return el;
}

/**
 * @param className
 * @param label
 * @param previewLines
 * @param paint Defaults to plain text.
 */
function collapsible(
  className: string,
  label: string,
  previewLines: number,
  paint?: (body: HTMLElement, value: string) => void,
): Collapsible {
  const el = document.createElement('div');
  el.className = className;
  const body = document.createElement('pre');
  body.className = `${className}-text`;
  body.tabIndex = 0;
  body.setAttribute('aria-label', label);
  const more = createUiButton({ variant: 'custom', className: 'step-more' });
  el.append(body);
  let full: string | undefined;
  let expanded = false;
  function render(value: string): void {
    if (paint) paint(body, value);
    else if (body.textContent !== value) body.textContent = value;
  }
  more.addEventListener('click', () => {
    expanded = true;
    render(full ?? '');
    body.focus({ preventScroll: true });
    more.remove();
  });
  function update(text: string): void {
    const next = text.replace(/\n+$/, '');
    if (next === full) return;
    full = next;
    const lines = expanded ? [] : next.split('\n');
    if (lines.length <= previewLines) {
      render(next);
      if (el.contains(more)) more.remove();
      return;
    }
    render(lines.slice(0, previewLines).join('\n'));
    more.textContent = `Tampilkan semua (${lines.length} baris)`;
    more.setAttribute('aria-label', `${label}: tampilkan semua ${lines.length} baris`);
    if (!el.contains(more)) el.append(more);
  }
  return { el, update };
}

/** Keep the prompt and output nodes mounted while the command is running. */
export function createCommandDetail(command: string): { el: HTMLElement, update: (output: string | undefined, state: string) => void } {
  const el = document.createElement('div');
  el.className = 'step-command';
  el.tabIndex = 0;
  el.setAttribute('aria-label', 'Perintah dan keluarannya');
  const prompt = collapsible('step-command-line', 'Perintah', COMMAND_PREVIEW_LINES, (body, value) => {
    const sign = document.createElement('span');
    sign.className = 'step-command-prompt';
    sign.textContent = '$ ';
    const code = document.createElement('span');
    highlightInto(code, value, 'bash');
    body.replaceChildren(sign, code);
  });
  // Output of file reads and searches is coloured by the file's language.
  const mode = outputMode(shellCommand(command));
  prompt.update(shellCommand(command));
  el.append(prompt.el);
  let result: Collapsible | undefined;
  let empty: HTMLParagraphElement | undefined;
  function update(output: string | undefined, state: string): void {
    if (output && output !== command && output.trim()) {
      if (empty) {
        empty.remove();
        empty = undefined;
      }
      if (!result) {
        result = collapsible('step-command-output', 'Keluaran', OUTPUT_PREVIEW_LINES,
          mode ? (body, value) => renderCodeOutput(body, value, mode) : undefined);
        el.append(result.el);
      }
      result.update(output);
      return;
    }
    result?.el.remove();
    result = undefined;
    if (state !== 'running' && !empty) {
      empty = document.createElement('p');
      empty.className = 'step-command-empty';
      empty.textContent = 'Tidak ada output';
      el.append(empty);
    }
  }
  return { el, update };
}

export function createCommandView(command: string, output: string | undefined, state: string): HTMLElement {
  const view = createCommandDetail(command);
  view.update(output, state);
  return view.el;
}

const todoLabels: Record<TodoStatus, string> = { pending: 'Belum', in_progress: 'Sedang dikerjakan', completed: 'Selesai' };

interface TodoRow {
  item: HTMLLIElement;
  text: HTMLSpanElement;
  status: HTMLSpanElement;
}

/** Inline checklist for the agent's todo list. */
export function createTodoCard(): {
  el: HTMLElement,
  update: (todos: { text: string, status: TodoStatus }[], live: boolean) => void,
} {
  const el = document.createElement('section');
  el.className = 'todo-card';
  el.setAttribute('aria-label', 'Rencana agen');
  const header = document.createElement('div');
  header.className = 'todo-card-header';
  const title = document.createElement('p');
  title.className = 'todo-card-title';
  const progress = document.createElement('span');
  progress.className = 'todo-progress';
  progress.setAttribute('aria-hidden', 'true');
  const fill = document.createElement('span');
  fill.className = 'todo-progress-fill';
  progress.append(fill);
  header.append(title, progress);
  const list = document.createElement('ul');
  list.className = 'todo-list';
  el.append(header, list);
  const rows: TodoRow[] = [];

  return {
    el,
    /**
     * @param todos
     * @param live Whether the current item's marker can animate.
     */
    update(todos, live) {
      const nextLive = String(live);
      if (el.dataset.live !== nextLive) el.dataset.live = nextLive;
      const done = todos.filter(todo => todo.status === 'completed').length;
      const titleText = `Rencana · ${done}/${todos.length} selesai`;
      if (title.textContent !== titleText) {
        title.textContent = titleText;
        fill.style.transform = `scaleX(${todos.length ? done / todos.length : 0})`;
      }
      todos.forEach((todo, index) => {
        if (!rows[index]) {
          const item = document.createElement('li');
          item.className = 'todo-item';
          const mark = document.createElement('span');
          mark.className = 'todo-mark';
          mark.setAttribute('aria-hidden', 'true');
          const text = document.createElement('span');
          text.className = 'todo-text';
          const status = document.createElement('span');
          status.className = 'sr-only';
          item.append(mark, text, status);
          list.append(item);
          rows.push({ item, text, status });
        }
        const row = rows[index];
        if (row.text.textContent !== todo.text) row.text.textContent = todo.text;
        if (row.item.dataset.status !== todo.status) {
          row.item.dataset.status = todo.status;
          row.status.textContent = ` (${todoLabels[todo.status]})`;
        }
      });
      while (rows.length > todos.length) rows.pop()?.item.remove();
    },
  };
}
