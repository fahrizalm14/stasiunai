// DOM pieces for rich agent steps: +/− stats, inline diffs, command blocks and the todo checklist.
// All agent data goes in through textContent only.
const COMMAND_PREVIEW_LINES = 4;
const OUTPUT_PREVIEW_LINES = 6;

const LANGUAGES = {
  js: 'javascript', mjs: 'javascript', cjs: 'javascript', jsx: 'javascript',
  ts: 'typescript', tsx: 'typescript', mts: 'typescript', cts: 'typescript',
  py: 'python', rb: 'ruby', php: 'php', java: 'java', kt: 'kotlin', swift: 'swift',
  go: 'go', rs: 'rust', c: 'c', h: 'c', cc: 'cpp', cpp: 'cpp', hpp: 'cpp', cs: 'csharp',
  css: 'css', scss: 'scss', less: 'less', html: 'xml', htm: 'xml', svg: 'xml', xml: 'xml',
  json: 'json', md: 'markdown', sh: 'bash', bash: 'bash', zsh: 'bash',
  sql: 'sql', yml: 'yaml', yaml: 'yaml', toml: 'ini', ini: 'ini',
};

/**
 * highlight.js language for a file path, or '' when unknown.
 * @param {string} [path]
 */
export function languageForPath(path = '') {
  const ext = path.split('/').pop()?.split('.').slice(1).pop()?.toLowerCase() ?? '';
  return Object.hasOwn(LANGUAGES, ext) ? LANGUAGES[ext] : '';
}

/**
 * Fill an element with syntax-coloured code. highlight.js output only reaches the DOM after
 * DOMPurify keeps nothing but <span class>; without either library the text stays plain.
 * @param {HTMLElement} el
 * @param {string} text
 * @param {string} language
 */
export function highlightInto(el, text, language) {
  const hljs = globalThis.hljs;
  const purify = globalThis.DOMPurify;
  if (language && text && hljs?.getLanguage?.(language) && purify?.sanitize) {
    try {
      const html = hljs.highlight(text, { language, ignoreIllegals: true }).value;
      const fragment = purify.sanitize(html, {
        ALLOWED_TAGS: ['span'], ALLOWED_ATTR: ['class'], RETURN_DOM_FRAGMENT: true,
      });
      el.replaceChildren(fragment);
      return;
    } catch {
      // Fall through to plain text.
    }
  }
  el.textContent = text;
}

/**
 * "+12 −4" badge; parts with zero are omitted.
 * @param {number} added
 * @param {number} removed
 * @param {string} [prefix] Optional status letter (A = added, D = deleted).
 */
export function createStats(added, removed, prefix = '') {
  const el = document.createElement('span');
  el.className = 'step-stats';
  updateStats(el, added, removed, prefix);
  return el;
}

/** @param {HTMLElement} el @param {number} added @param {number} removed @param {string} [prefix] */
export function updateStats(el, added, removed, prefix = '') {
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
 * @param {string[]} lines Lines prefixed with '+', '-', ' ' or '@'.
 * @param {string} [path] File path, used to pick the syntax colouring.
 */
export function createDiffView(lines, path) {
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

function collapsible(className, text, label, previewLines, language = '') {
  const wrap = document.createElement('div');
  wrap.className = className;
  const lines = text.replace(/\n+$/, '').split('\n');
  const body = document.createElement('pre');
  body.className = `${className}-text`;
  const full = lines.join('\n');
  const long = lines.length > previewLines;
  const render = value => {
    if (!language) {
      body.textContent = value;
      return;
    }
    const prompt = document.createElement('span');
    prompt.className = 'step-command-prompt';
    prompt.textContent = '$ ';
    const code = document.createElement('span');
    highlightInto(code, value, language);
    body.replaceChildren(prompt, code);
  };
  render(long ? lines.slice(0, previewLines).join('\n') : full);
  wrap.append(body);
  if (long) {
    const more = document.createElement('button');
    more.type = 'button';
    more.className = 'step-more';
    more.textContent = `Tampilkan semua (${lines.length} baris)`;
    more.setAttribute('aria-label', `${label}: tampilkan semua ${lines.length} baris`);
    more.addEventListener('click', () => {
      render(full);
      body.tabIndex = 0;
      body.setAttribute('aria-label', label);
      body.focus();
      more.remove();
    });
    wrap.append(more);
  }
  return wrap;
}

/**
 * Command block: "$ command" followed by its output (or "Tidak ada output").
 * @param {string} command
 * @param {string} output
 * @param {string} state
 */
export function createCommandView(command, output, state) {
  const el = document.createElement('div');
  el.className = 'step-command';
  el.tabIndex = 0;
  el.setAttribute('aria-label', 'Perintah dan keluarannya');
  const prompt = collapsible('step-command-line', command, 'Perintah', COMMAND_PREVIEW_LINES, 'bash');
  el.append(prompt);
  const trimmed = output && output !== command ? output : '';
  if (trimmed.trim()) {
    el.append(collapsible('step-command-output', trimmed, 'Keluaran', OUTPUT_PREVIEW_LINES));
  } else if (state !== 'running') {
    const empty = document.createElement('p');
    empty.className = 'step-command-empty';
    empty.textContent = 'Tidak ada output';
    el.append(empty);
  }
  return el;
}

const todoLabels = { pending: 'Belum', in_progress: 'Sedang dikerjakan', completed: 'Selesai' };

/** Inline checklist for the agent's todo list. */
export function createTodoCard() {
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
  const rows = [];

  return {
    el,
    /**
     * @param {{text: string, status: 'pending'|'in_progress'|'completed'}[]} todos
     * @param {boolean} live Whether the current item's marker can animate.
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
      while (rows.length > todos.length) rows.pop().item.remove();
    },
  };
}
