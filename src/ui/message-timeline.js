import { createMarkdownView } from './markdown.js';
import { displayPath, summarizeSteps, changedFiles, testResultForStep, totals } from './step-summary.js';
import { createCommandView, createDiffView, createStats, createTodoCard, updateStats } from './step-views.js';
import { createSpinner } from './spinner.js';
import { createWorkBlock, oneLine } from './work-block.js';

const kindLabels = {
  tool: 'Alat',
  command: 'Perintah',
  file: 'File',
  plan: 'Rencana',
  thinking: 'Berpikir',
};
const opLabels = {
  read: 'Baca',
  edit: 'Edit',
  create: 'Buat',
  delete: 'Hapus',
  search: 'Cari',
  command: 'Perintah',
  todo: 'Rencana',
};
const stateLabels = { running: 'Berjalan', error: 'Gagal', done: 'Selesai' };

/** @param {import('./state.js').AgentStep} step */
function hasDetail(step) {
  return Boolean(step.detail || step.info?.diff?.length || step.info?.command);
}

/** Steps with nothing to show (bare reasoning markers, unnamed tool activity) are not rendered as rows. */
function isNoise(step) {
  if (step.state === 'running' || step.state === 'error' || hasDetail(step)) return false;
  return step.kind === 'thinking' || (step.kind === 'tool' && step.title === 'Aktivitas agen');
}

/** Row title: relative file path or the command itself when the step carries them. */
function stepTitle(step, handlers) {
  const info = step.info;
  const show = handlers.displayPath ?? displayPath;
  if (info?.command) return oneLine(info.command);
  if (info?.files?.length > 1) return `${info.files.length} file`;
  if (info?.path && info.op !== 'search') return show(info.path);
  if (info?.op === 'search' && info.path) return `${step.title} ${info.path}`;
  return step.title;
}

/** Rich detail for a step (diff, command block, or raw text). */
function createDetail(step, handlers) {
  const info = step.info;
  if (info?.command) return createCommandView(info.command, step.detail, step.state);
  if (info?.diff?.length) return createDiffView(info.diff, info.path);
  if (info?.files?.length > 1) {
    const show = handlers.displayPath ?? displayPath;
    const pre = document.createElement('pre');
    pre.className = 'step-detail';
    pre.textContent = info.files.map(file => `${file.op === 'create' ? 'A' : file.op === 'delete' ? 'D' : 'M'}  ${show(file.path)}`).join('\n');
    return pre;
  }
  const pre = document.createElement('pre');
  pre.className = 'step-detail';
  pre.textContent = step.detail;
  return pre;
}

function createStepRow(onOpen, handlers = {}) {
  const el = document.createElement('details');
  el.className = 'step-item';

  const summary = document.createElement('summary');
  const kind = document.createElement('span');
  kind.className = 'step-kind';
  const title = document.createElement('span');
  title.className = 'step-title';
  const stats = createStats(0, 0);
  const status = document.createElement('span');
  status.className = 'step-status';
  const openLink = document.createElement('button');
  openLink.type = 'button';
  openLink.className = 'step-open';
  openLink.textContent = 'Buka di panel';
  openLink.hidden = true;
  summary.append(kind, title, stats, openLink, status);
  el.append(summary);

  let step;
  let artifactPath = '';
  openLink.addEventListener('click', event => {
    // Inside <summary>: keep the click from toggling the step row.
    event.preventDefault();
    event.stopPropagation();
    if (artifactPath) handlers.onOpenArtifact?.(artifactPath);
  });
  let detail;
  let detailStep;
  function syncDetail() {
    if (!el.open || !step || !hasDetail(step)) {
      detail?.remove();
      detail = undefined;
      detailStep = undefined;
      return;
    }
    if (detail && detailStep === step) return;
    // The detail is the last child of the row, so a rebuild can simply replace it there.
    detail?.remove();
    detail = createDetail(step, handlers);
    if (detail.className === 'step-detail') {
      detail.tabIndex = 0;
      detail.setAttribute('aria-label', 'Keluaran langkah');
    }
    el.append(detail);
    detailStep = step;
  }

  summary.addEventListener('click', event => {
    if (!step || !hasDetail(step)) event.preventDefault();
  });
  el.addEventListener('toggle', () => {
    if (el.open) onOpen(el);
    syncDetail();
  });

  return {
    el,
    /** @param {import('./state.js').AgentStep} next */
    update(next) {
      if (next === step) return;
      step = next;
      const state = Object.hasOwn(stateLabels, step.state) ? step.state : 'done';
      el.dataset.state = state;
      const op = step.info?.op;
      kind.textContent = op && Object.hasOwn(opLabels, op) ? opLabels[op]
        : Object.hasOwn(kindLabels, step.kind) ? kindLabels[step.kind] : 'Langkah';
      title.textContent = stepTitle(step, handlers);
      title.title = step.info?.path ?? step.info?.command ?? step.title;
      const files = changedFiles([step]);
      const sum = totals(files);
      const tests = testResultForStep(step);
      updateStats(stats, sum.added, sum.removed, files.length === 1 && files[0].op === 'create' ? 'A' : '');
      status.textContent = tests && state === 'done'
        ? `${tests.passed} lulus${tests.skipped ? ` · ${tests.skipped} dilewati` : ''}${tests.failed ? ` · ${tests.failed} gagal` : ''}`
        : state === 'done' ? '' : stateLabels[state];
      status.hidden = !status.textContent;
      artifactPath = step.kind === 'file' ? handlers.artifactForStep?.(step) ?? '' : '';
      openLink.hidden = !artifactPath || !handlers.onOpenArtifact;
      openLink.setAttribute('aria-label', `Buka ${artifactPath.split('/').pop() || 'artefak'} di panel`);
      const expandable = hasDetail(step);
      summary.setAttribute('aria-disabled', String(!expandable));
      summary.tabIndex = expandable ? 0 : -1;
      if (!expandable && el.open) el.open = false;
      syncDetail();
    },
  };
}

function createStepGroup(handlers) {
  const el = document.createElement('details');
  el.className = 'step-group';

  const summary = document.createElement('summary');
  const label = document.createElement('span');
  label.className = 'step-group-label';
  const stats = createStats(0, 0);
  const preview = document.createElement('span');
  preview.className = 'step-group-preview';
  const spinner = createSpinner({ size: 12, className: 'step-group-spinner' });
  spinner.hidden = true;
  summary.append(spinner, label, stats, preview);
  el.append(summary);

  const list = document.createElement('div');
  list.className = 'step-group-list';
  list.tabIndex = 0;
  list.setAttribute('role', 'group');
  list.setAttribute('aria-label', 'Daftar langkah agen');
  el.append(list);

  const rows = new Map();
  let steps = [];
  let openedRow;
  let openedBefore = false;

  function selectRow(row) {
    if (openedRow && openedRow !== row) openedRow.open = false;
    openedRow = row;
  }

  function syncRows() {
    steps.forEach((step, index) => {
      let row = rows.get(step.id);
      if (!row) {
        row = createStepRow(selectRow, handlers);
        rows.set(step.id, row);
      }
      row.update(step);
      const current = list.children[index];
      if (current !== row.el) list.insertBefore(row.el, current ?? null);
    });
    while (list.children.length > steps.length) {
      list.children[steps.length].remove();
    }
    if (rows.size > steps.length) {
      const ids = new Set(steps.map(step => step.id));
      for (const [id, row] of rows) {
        if (ids.has(id)) continue;
        if (openedRow === row.el) openedRow = undefined;
        rows.delete(id);
      }
    }
  }

  el.addEventListener('toggle', () => {
    if (!el.open) return;
    syncRows();
    if (!openedBefore && steps.length === 1 && steps[0].detail) {
      const first = rows.get(steps[0].id).el;
      first.open = true;
      selectRow(first);
    }
    openedBefore = true;
  });

  return {
    el,
    /** @param {import('./state.js').AgentStep[]} next */
    update(next) {
      if (next.length === steps.length && next.every((step, i) => step === steps[i])) return;
      steps = next;
      const running = steps.filter(step => step.state === 'running');
      label.textContent = summarizeSteps(steps);
      const sum = totals(changedFiles(steps));
      updateStats(stats, sum.added, sum.removed);
      const current = running.at(-1);
      spinner.hidden = !current;
      el.dataset.state = current ? 'running' : steps.some(step => step.state === 'error') ? 'error' : 'done';
      preview.textContent = current ? stepTitle(current, handlers) : '';
      preview.hidden = !current;
      if (el.open) syncRows();
    },
  };
}

/** @param {{ artifactForStep?: (step: object) => string, onOpenArtifact?: (path: string) => void }} [handlers] */
export function createMessageTimeline(handlers = {}) {
  const el = document.createElement('div');
  el.className = 'message-timeline';
  const textViews = new Map();
  const stepGroups = new Map();
  /** @type {ReturnType<typeof createTodoCard> | undefined} */
  let todoCard;
  const work = createWorkBlock();

  /**
   * @param {string} text
   * @param {import('./state.js').AgentStep[]} steps
   * @param {boolean} [live] Turn still running.
   */
  function update(text, steps, live = false) {
    // Only the latest todo list is shown, as a checklist card at the point it was last written.
    const lastTodo = steps.findLast(step => step.info?.op === 'todo' && step.info.todos?.length);
    const keys = new Set();
    const nodes = [];
    let offset = 0;
    let precedingStep = null;
    let groupSteps = [];

    function flushGroup() {
      if (!groupSteps.length) return;
      const id = groupSteps[0].id;
      let group = stepGroups.get(id);
      if (!group) {
        group = createStepGroup(handlers);
        stepGroups.set(id, group);
      }
      group.update(groupSteps);
      keys.add(id);
      nodes.push(group.el);
      groupSteps = [];
    }

    function addText(end) {
      const segment = text.slice(offset, end);
      offset = end;
      if (!segment.trim()) return;
      flushGroup();
      let view = textViews.get(precedingStep);
      if (!view) {
        view = createMarkdownView();
        textViews.set(precedingStep, view);
      }
      view.update(segment);
      nodes.push(view.host);
    }

    for (const step of steps) {
      const end = Number.isSafeInteger(step.textOffset)
        ? Math.max(offset, Math.min(text.length, step.textOffset))
        : offset;
      addText(end);
      precedingStep = step.id;
      if (step.info?.op === 'todo' && step.info.todos?.length) {
        if (step !== lastTodo) continue;
        flushGroup();
        todoCard ??= createTodoCard();
        todoCard.update(step.info.todos, live);
        nodes.push(todoCard.el);
        continue;
      }
      if (!isNoise(step)) groupSteps.push(step);
    }
    const processEnd = nodes.length;
    flushGroup();
    const processNodes = nodes.slice(0, processEnd);
    const trailingGroup = nodes.slice(processEnd);
    addText(text.length);

    // Everything before the final answer collapses into one work block once there is more than one piece.
    const process = [...processNodes, ...trailingGroup].filter(node => node !== todoCard?.el);
    const workSteps = steps.filter(step => step.info?.op !== 'todo' && !isNoise(step));
    let top = nodes;
    // A single step group (with or without one intro line) is already compact; narration splitting it is not.
    if (process.filter(node => node.className === 'step-group').length > 1) {
      const answer = nodes.slice(processNodes.length + trailingGroup.length);
      const lastText = text.slice(0, Math.min(text.length, workSteps.at(-1)?.textOffset ?? text.length)).trim();
      const running = workSteps.findLast(step => step.state === 'running');
      work.update(workSteps, running ? stepTitle(running, handlers) : lastText.split('\n').at(-1) ?? '', live);
      process.forEach((node, index) => {
        const current = work.body.children[index];
        if (current !== node) work.body.insertBefore(node, current ?? null);
      });
      top = [work.el, ...(todoCard && nodes.includes(todoCard.el) ? [todoCard.el] : []), ...answer];
    } else if (work.el.isConnected) {
      work.el.remove();
    }

    top.forEach((node, index) => {
      const current = el.children[index];
      if (current !== node) el.insertBefore(node, current ?? null);
    });
    const active = new Set(nodes);
    if (todoCard && !active.has(todoCard.el)) {
      todoCard.el.remove();
      todoCard = undefined;
    }
    for (const [id, group] of stepGroups) {
      if (keys.has(id)) continue;
      group.el.remove();
      stepGroups.delete(id);
    }
    for (const [id, view] of textViews) {
      if (active.has(view.host)) continue;
      view.host.remove();
      textViews.delete(id);
    }
  }

  return { el, update };
}
