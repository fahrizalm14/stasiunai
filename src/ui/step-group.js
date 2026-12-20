import { t } from '../core/i18n/index.js';
import { displayPath, summarizeSteps, changedFiles, testResultForStep, totals } from './step-summary.js';
import { createCommandDetail, createDiffView, createStats, languageForPath, updateStats } from './step-views.js';
import { renderCodeOutput } from './code-output.js';
import { oneLine } from './work-block.js';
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

const IMAGE_PATH = /\.(png|jpe?g|gif|webp|bmp|ico|tiff?|heic|avif)$/i;
const IMAGE_DATA = /"type"\s*:\s*"image"|"media_type"\s*:\s*"image\/|data:image\/|^\s*(iVBORw0KGgo|\/9j\/|R0lGOD)/;

/**
 * Raw output that cannot be shown as text: an image file read (base64/JSON blocks) or binary bytes.
 * @param {import('./state.js').AgentStep} step
 */
export function isUnreadableDetail(step) {
  const detail = typeof step.detail === 'string' ? step.detail : '';
  if (!detail || step.info?.command) return false;
  if (step.info?.op === 'read' && IMAGE_PATH.test(step.info.path ?? '')) return true;
  return IMAGE_DATA.test(detail.slice(0, 2000)) || /[\u0000\uFFFD]/.test(detail.slice(0, 2000));
}

/** @param {import('./state.js').AgentStep} step */
function hasDetail(step) {
  return Boolean((step.detail && !isUnreadableDetail(step)) || step.info?.diff?.length
    || step.info?.files?.length > 1 || step.info?.command);
}

/**
 * Steps with nothing to show are not rendered as rows. Unrecognized CLI events keep their raw JSON
 * as detail, so they stay hidden unless they failed; a failure is still shown for diagnosis.
 */
export function isNoise(step) {
  if (step.kind === 'tool' && step.title === 'Aktivitas agen') return step.state !== 'error';
  if (step.state === 'running' || step.state === 'error' || hasDetail(step)) return false;
  return step.kind === 'thinking';
}

/** Row title: relative file path or the command itself when the step carries them. */
export function stepTitle(step, handlers) {
  const info = step.info;
  const show = handlers.displayPath ?? displayPath;
  if (step.kind === 'input') return oneLine(step.detail) || step.title;
  if (info?.command) return oneLine(info.command);
  if (info?.files?.length > 1) return `${info.files.length} file`;
  if (info?.path && info.op !== 'search') return show(info.path);
  if (info?.op === 'search' && info.path) return `${step.title} ${info.path}`;
  return step.title;
}

function detailText(step, handlers) {
  const files = step.info?.files;
  if (!(files?.length > 1)) return step.detail;
  const show = handlers.displayPath ?? displayPath;
  return files.map(file => `${file.op === 'create' ? 'A' : file.op === 'delete' ? 'D' : 'M'}  ${show(file.path)}`).join('\n');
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
  let commandView;
  function syncDetail() {
    if (!el.open || !step || !hasDetail(step)) {
      detail?.remove();
      detail = undefined;
      detailStep = undefined;
      commandView = undefined;
      return;
    }
    if (detail && detailStep === step) return;
    const { command, diff, path } = step.info ?? {};
    let next;
    if (command) {
      if (!commandView || command !== detailStep?.info?.command) commandView = createCommandDetail(command);
      commandView.update(step.detail, step.state);
      next = commandView.el;
    } else if (diff?.length) {
      commandView = undefined;
      next = detail?.className === 'step-diff' && diff === detailStep.info?.diff && path === detailStep.info?.path
        ? detail : createDiffView(diff, path);
    } else {
      commandView = undefined;
      next = detail?.className === 'step-detail' ? detail : document.createElement('pre');
      next.className = 'step-detail';
      next.tabIndex = 0;
      next.setAttribute('aria-label', t('chat.ui.25'));
      const text = detailText(step, handlers);
      // File reads are coloured by the file's language (Claude Read, agy view_file).
      const language = step.info?.op === 'read' ? languageForPath(step.info.path) : '';
      if (next.textContent !== text || next.dataset.language !== language) {
        next.dataset.language = language;
        renderCodeOutput(next, text, language ? { language, search: false } : null);
      }
    }
    if (next !== detail) {
      detail?.remove();
      detail = next;
      el.append(detail);
    }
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

export function createStepGroup(handlers) {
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
    // Task links need the row now, before the asynchronous details toggle event.
    reveal(stepId) {
      const step = steps.find(item => String(item.id) === stepId);
      if (!step) return;
      openedBefore = true;
      el.open = true;
      syncRows();
      return rows.get(step.id).el;
    },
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
