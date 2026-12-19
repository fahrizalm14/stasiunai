import { t } from '../core/i18n/index.js';
import { createAnswerFiles } from './answer-files.js';
import { createMarkdownView } from './markdown.js';
import { displayPath, summarizeSteps, changedFiles, testResultForStep, totals } from './step-summary.js';
import { createCommandView, createDiffView, createStats, createTodoCard, updateStats } from './step-views.js';
import { createWorkBlock, oneLine } from './work-block.js';
import { readPlanBlocks } from '../core/plans.js';
import { pendingQuestionRanges, questionRanges } from '../core/questions.js';
import { artifactReportLines } from '../core/turn-artifacts.js';
import { createIcon } from './icons.js';
import { createFileIcon } from './language-icons.js';

const kindLabels = {
  get tool() { return t('chat.ui.28'); },
  get command() { return t('chat.ui.29'); },
  file: 'File',
  get plan() { return t('chat.ui.30'); },
  get thinking() { return t('chat.ui.31'); },
  get input() { return t('chat.ui.32'); },
};
const opLabels = {
  get read() { return t('chat.ui.33'); },
  get edit() { return t('chat.ui.34'); },
  get create() { return t('chat.ui.35'); },
  get delete() { return t('chat.ui.36'); },
  get search() { return t('chat.ui.37'); },
  get command() { return t('chat.ui.29'); },
  get todo() { return t('chat.ui.30'); },
};
const stateLabels = { get running() { return t('chat.ui.38'); }, get error() { return t('chat.ui.3'); }, get done() { return t('chat.ui.1'); } };
const kindIcons = {
  tool: 'cpu', command: 'terminal', file: 'file', plan: 'list-checks', thinking: 'sparkle', input: 'message',
};
const opIcons = {
  read: 'file', edit: 'pencil', create: 'file', delete: 'trash', search: 'search',
  command: 'terminal', todo: 'list-checks',
};

/** @param {import('./state.js').AgentStep} step */
function hasDetail(step) {
  return Boolean(step.detail || step.info?.diff?.length || step.info?.command);
}

/**
 * Steps with nothing to show are not rendered as rows. Unrecognized CLI events keep their raw JSON
 * as detail, so they stay hidden unless they failed; a failure is still shown for diagnosis.
 */
function isNoise(step) {
  if (step.kind === 'tool' && step.title === 'Aktivitas agen') return step.state !== 'error';
  if (step.state === 'running' || step.state === 'error' || hasDetail(step)) return false;
  return step.kind === 'thinking';
}

function isDeliveredFile(step) {
  return step.kind === 'file' && (step.output || ['Gambar dihasilkan', 'Artefak dihasilkan'].includes(step.title));
}

/** Row title: relative file path or the command itself when the step carries them. */
function stepTitle(step, handlers) {
  const info = step.info;
  const show = handlers.displayPath ?? displayPath;
  if (step.kind === 'input') return oneLine(step.detail) || step.title;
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
  const kindIcon = document.createElement('span');
  kindIcon.className = 'step-kind-icon';
  kindIcon.setAttribute('aria-hidden', 'true');
  const kindText = document.createElement('span');
  kindText.className = 'step-kind-text';
  kind.append(kindIcon, kindText);
  const fileIcon = document.createElement('span');
  fileIcon.className = 'step-file-icon';
  fileIcon.hidden = true;
  const title = document.createElement('span');
  title.className = 'step-title';
  const stats = createStats(0, 0);
  const status = document.createElement('span');
  status.className = 'step-status';
  const background = document.createElement('span');
  background.className = 'step-background';
  background.textContent = t('chat.ui.18');
  background.hidden = true;
  const openLink = document.createElement('button');
  openLink.type = 'button';
  openLink.className = 'step-open';
  openLink.textContent = t('chat.ui.24');
  openLink.hidden = true;
  summary.append(kind, fileIcon, title, stats, openLink, background, status);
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
      detail.setAttribute('aria-label', t('chat.ui.25'));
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
      if (step.id !== undefined) el.dataset.stepId = String(step.id);
      const state = Object.hasOwn(stateLabels, step.state) ? step.state : 'done';
      el.dataset.state = state;
      background.hidden = !step.background;
      background.dataset.state = state;
      el.dataset.kind = step.info?.command ? 'command' : step.kind;
      const op = step.info?.op;
      const iconName = op && Object.hasOwn(opIcons, op) ? opIcons[op] : kindIcons[step.kind] ?? 'cpu';
      if (kindIcon.dataset.icon !== iconName) {
        kindIcon.dataset.icon = iconName;
        kindIcon.replaceChildren(createIcon(iconName, { size: 13, strokeWidth: 1.6 }));
      }
      kindText.textContent = op && Object.hasOwn(opLabels, op) ? opLabels[op]
        : Object.hasOwn(kindLabels, step.kind) ? kindLabels[step.kind] : t('chat.ui.27');
      title.textContent = stepTitle(step, handlers);
      title.title = step.info?.path ?? step.info?.command ?? step.title;
      const files = changedFiles([step]);
      const sum = totals(files);
      const tests = testResultForStep(step);
      updateStats(stats, sum.added, sum.removed, files.length === 1 && files[0].op === 'create' ? 'A' : '');
      status.textContent = tests && state === 'done'
        ? `${tests.passed} lulus${tests.skipped ? ` · ${tests.skipped} dilewati` : ''}${tests.failed ? ` · ${tests.failed} gagal` : ''}`
        : step.backgroundInterrupted ? 'Status tidak tersedia' : state === 'done' ? '' : stateLabels[state];
      status.hidden = !status.textContent;
      artifactPath = step.kind === 'file' ? handlers.artifactForStep?.(step) ?? '' : '';
      // Any file the step touched gets its icon, not only the artifact kinds that can open in the panel.
      const fileName = step.kind === 'file' && !(step.info?.files?.length > 1) ? step.info?.path || artifactPath : '';
      if (fileIcon.dataset.file !== fileName) {
        fileIcon.dataset.file = fileName;
        fileIcon.replaceChildren(...(fileName ? [createFileIcon(fileName)] : []));
        fileIcon.hidden = !fileName;
      }
      // A file step shows its file-type icon in place of the operation icon; the kind label still names the operation.
      kindIcon.hidden = Boolean(fileName);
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
  summary.append(label, stats, preview);
  el.append(summary);

  const list = document.createElement('div');
  list.className = 'step-group-list';
  list.tabIndex = 0;
  list.setAttribute('role', 'group');
  list.setAttribute('aria-label', t('chat.ui.26'));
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
    inline(enabled, expanded) {
      summary.hidden = enabled;
      if (enabled && expanded && !el.open) {
        el.open = true;
        syncRows();
      }
    },
    /** @param {import('./state.js').AgentStep[]} next */
    update(next) {
      if (next.length === steps.length && next.every((step, i) => step === steps[i])) return;
      steps = next;
      const files = changedFiles(steps);
      label.textContent = summarizeSteps(steps, files);
      const sum = totals(files);
      updateStats(stats, sum.added, sum.removed);
      const current = steps.findLast(step => step.state === 'running');
      el.dataset.state = current ? 'running' : steps.some(step => step.state === 'error') ? 'error' : 'done';
      preview.textContent = current ? stepTitle(current, handlers) : '';
      preview.hidden = !current;
      if (el.open) syncRows();
    },
  };
}

/** @param {{ artifactForStep?: (step: object) => string, onOpenArtifact?: (path: string) => void, onOpenChanges?: (path: string) => void }} [handlers] */
export function createMessageTimeline(handlers = {}, options = {}) {
  const el = document.createElement('div');
  el.className = 'message-timeline';
  const textViews = new Map();
  const stepGroups = new Map();
  const answerKey = Symbol('answer');
  let files;
  /** @type {ReturnType<typeof createTodoCard> | undefined} */
  let todoCard;
  const work = createWorkBlock(options);
  let inlineGroup;
  work.el.addEventListener('toggle', () => inlineGroup?.inline(true, work.el.open));

  /**
   * @param {string} text
   * @param {import('./state.js').AgentStep[]} steps
   * @param {boolean} [live] Turn still running.
   * @param {number} [answerOffset] Explicit final-answer boundary when the CLI provides one.
   * @param {boolean} [hideQuestion] The question block is shown as an answer card instead.
   */
  function update(text, steps, live = false, answerOffset, hideQuestion = false, deliveries = null) {
    const lastTodo = steps.findLast(step => step.info?.op === 'todo' && Array.isArray(step.info.todos));
    // While streaming, question blocks stay hidden: unfinished ones, and finished ones that will become
    // the dock question once the turn settles. Otherwise the block flashes as markdown and shifts layout.
    const ranges = [
      ...(lastTodo ? readPlanBlocks(text).ranges : []),
      ...(hideQuestion || live ? questionRanges(text) : []),
      ...(live ? pendingQuestionRanges(text) : []),
      ...(deliveries?.length ? artifactReportLines(text).filter(item => deliveries.includes(item.path))
        .map(({ start, end }) => [start, end]) : []),
    ]
      .sort((a, b) => a[0] - b[0]);
    const finalStart = Number.isSafeInteger(answerOffset) ? Math.max(0, Math.min(text.length, answerOffset)) : null;
    const keys = new Set();
    const nodes = [];
    const activeText = new Set();
    let offset = 0;
    let precedingStep = null;
    let groupSteps = [];
    let latestNarration = '';
    let showFiles = false;

    function visibleText(start, end) {
      let visible = '';
      for (const [first, last] of ranges) {
        if (last <= start) continue;
        if (first >= end) break;
        visible += text.slice(start, Math.max(start, first));
        start = Math.min(end, last);
      }
      return visible + text.slice(start, end);
    }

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
      let segment = visibleText(offset, end);
      if (deliveries === null && precedingStep === answerKey && !live && /^Artefak:[ \t]+/im.test(segment)) {
        files ??= createAnswerFiles({
          onOpenArtifact: handlers.onOpenArtifact,
          onOpenChanges: handlers.onOpenChanges,
          displayPath: handlers.displayPath,
        });
        const body = files.update(segment);
        if (body !== segment) {
          const showPath = handlers.displayPath ?? displayPath;
          const changedKeys = new Set(changedFiles(steps).flatMap(file => [file.path, showPath(file.path)]));
          const reported = artifactReportLines(segment)
            .map(item => item.path)
            .filter(path => !changedKeys.has(path) && !changedKeys.has(showPath(path)));
          if (reported.length) {
            files.update(reported.map(path => `Artefak: ${path}`).join('\n'));
            showFiles = true;
          } else {
            showFiles = false;
          }
          segment = body;
        }
      }
      offset = end;
      if (!segment.trim()) return;
      flushGroup();
      let view = textViews.get(precedingStep);
      if (!view) {
        view = createMarkdownView();
        textViews.set(precedingStep, view);
      }
      view.update(segment, live && precedingStep === answerKey);
      activeText.add(view.host);
      latestNarration = segment;
      nodes.push(view.host);
    }

    const workSteps = steps.filter(step => step.info?.op !== 'todo' && !isNoise(step)
      && !(step.output && deliveries?.includes(step.detail)));
    for (const step of workSteps) {
      const end = Number.isSafeInteger(step.textOffset)
        ? Math.max(offset, Math.min(finalStart ?? text.length, step.textOffset))
        : offset;
      if (!isDeliveredFile(step)) addText(end);
      precedingStep = step.id;
      groupSteps.push(step);
    }
    if (finalStart !== null) addText(finalStart);
    flushGroup();
    const process = nodes.splice(0);
    const narration = latestNarration;
    // Keep the answer in its own view even when it starts at the last step's offset.
    precedingStep = answerKey;
    addText(text.length);

    const top = [];
    const groups = [...keys].map(id => stepGroups.get(id));
    inlineGroup = groups.length === 1 ? groups[0] : undefined;
    for (const group of groups) group.inline(group === inlineGroup, work.el.open);
    if (process.length) {
      const running = workSteps.findLast(step => step.state === 'running');
      work.update(workSteps, running ? stepTitle(running, handlers) : narration.trim().split('\n').at(-1) ?? '', live);
      process.forEach((node, index) => {
        const current = work.body.children[index];
        if (current !== node) work.body.insertBefore(node, current ?? null);
      });
      top.push(work.el);
    } else if (work.el.isConnected) {
      work.el.remove();
    }

    if (lastTodo?.info.todos.length) {
      todoCard ??= createTodoCard();
      todoCard.update(lastTodo.info.todos, live);
      top.push(todoCard.el);
    } else if (todoCard) {
      todoCard.el.remove();
      todoCard = undefined;
    }
    top.push(...nodes);
    if (showFiles) top.push(files.el);
    else if (files?.el.isConnected) files.el.remove();
    top.forEach((node, index) => {
      const current = el.children[index];
      if (current !== node) el.insertBefore(node, current ?? null);
    });
    for (const [id, group] of stepGroups) {
      if (keys.has(id)) continue;
      group.el.remove();
      stepGroups.delete(id);
    }
    for (const [id, view] of textViews) {
      if (activeText.has(view.host)) continue;
      view.cleanup();
      view.host.remove();
      textViews.delete(id);
    }
  }

  return {
    el,
    update,
    cleanup() {
      for (const view of textViews.values()) view.cleanup();
      work.cleanup();
    },
  };
}
import { artifactReportLines } from '../core/turn-artifacts.js';
