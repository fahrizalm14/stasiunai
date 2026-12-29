import { createUiButton } from './primitives.js';
import { t } from '../core/i18n/index.js';
import { displayPath, summarizeSteps, changedFiles, testResultForStep, totals } from './step-summary.js';
import { createCommandDetail, createDiffView, createStats, languageForPath, updateStats } from './step-views.js';
import { renderCodeOutput } from './code-output.js';
import { oneLine } from './work-block.js';
import { createIcon } from './icons.js';
import { shellCommand } from './step-activity.js';
import { createFileIcon } from './language-icons.js';
import { afterFold } from './motion.js';
import { createScrollChase } from './scroll-chase.js';
import type { AgentStep } from './state.js';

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
type StepState = keyof typeof stateLabels;
const kindIcons = {
  tool: 'cpu', command: 'terminal', file: 'file', plan: 'list-checks', thinking: 'sparkle', input: 'message',
};
const opIcons = {
  read: 'file', edit: 'pencil', create: 'file', delete: 'trash', search: 'search',
  command: 'terminal', todo: 'list-checks',
};

const IMAGE_PATH = /\.(png|jpe?g|gif|webp|bmp|ico|tiff?|heic|avif)$/i;
const IMAGE_DATA = /"type"\s*:\s*"image"|"media_type"\s*:\s*"image\/|data:image\/|^\s*(iVBORw0KGgo|\/9j\/|R0lGOD)/;

/** Callbacks and display hooks the step rows and groups need from the chat. */
export interface StepHandlers {
  artifactForStep?: (step: AgentStep) => string | undefined;
  onOpenArtifact?: (path: string) => void;
  canOpenArtifact?: () => boolean;
  onOpenChanges?: (path: string) => void;
  onOpenLocalLink?: (href: string) => void;
  displayPath?: (path: string) => string;
}

export interface StepRow {
  el: HTMLDetailsElement;
  update(next: AgentStep): void;
}

export interface StepGroup {
  el: HTMLDetailsElement;
  /** Whether the reader has this step's row on screen. */
  shows(stepId: string): boolean;
  /** Open with the rows as they are: they were already on screen in another group. */
  keepOpen(): void;
  /** Opens the group so the step's row can be scrolled to; returns the row, if the step is here. */
  reveal(stepId: string): HTMLElement | undefined;
  inline(enabled: boolean, expanded: boolean): void;
  /** @param byActivity One activity of a longer run. */
  update(next: AgentStep[], byActivity?: boolean): void;
}

/**
 * Raw output that cannot be shown as text: an image file read (base64/JSON blocks) or binary bytes.
 */
export function isUnreadableDetail(step: AgentStep): boolean {
  const detail = typeof step.detail === 'string' ? step.detail : '';
  if (!detail || step.info?.command) return false;
  if (step.info?.op === 'read' && IMAGE_PATH.test(step.info.path ?? '')) return true;
  return IMAGE_DATA.test(detail.slice(0, 2000)) || /[\u0000\uFFFD]/.test(detail.slice(0, 2000));
}

function hasDetail(step: AgentStep): boolean {
  return Boolean((step.detail && !isUnreadableDetail(step)) || step.info?.diff?.length
    || (step.info?.files?.length ?? 0) > 1 || step.info?.command);
}

/**
 * Steps with nothing to show are not rendered as rows. Unrecognized CLI events keep their raw JSON
 * as detail, so they stay hidden unless they failed; a failure is still shown for diagnosis.
 */
export function isNoise(step: AgentStep): boolean {
  if (step.kind === 'tool' && step.title === 'Aktivitas agen') return step.state !== 'error';
  if (step.state === 'running' || step.state === 'error' || hasDetail(step)) return false;
  return step.kind === 'thinking';
}

/** Row title: relative file path or the command itself when the step carries them. */
export function stepTitle(step: AgentStep, handlers: StepHandlers = {}): string {
  const info = step.info;
  const show = handlers.displayPath ?? displayPath;
  if (step.kind === 'input') return oneLine(step.detail) || step.title;
  if (info?.command) return oneLine(shellCommand(info.command));
  if ((info?.files?.length ?? 0) > 1) return `${info?.files?.length} file`;
  if (info?.path && info.op !== 'search') return show(info.path);
  if (info?.op === 'search' && info.path) return `${step.title} ${info.path}`;
  return step.title;
}

function detailText(step: AgentStep, handlers: StepHandlers): string {
  const files = step.info?.files;
  if (!(files && files.length > 1)) return step.detail;
  const show = handlers.displayPath ?? displayPath;
  return files.map(file => `${file.op === 'create' ? 'A' : file.op === 'delete' ? 'D' : 'M'}  ${show(file.path)}`).join('\n');
}

function createStepRow(handlers: StepHandlers = {}): StepRow {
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
  const openLink = createUiButton({ variant: 'custom', className: 'step-open' });
  openLink.textContent = t('chat.ui.24');
  openLink.hidden = true;
  summary.append(kind, fileIcon, title, stats, openLink, background, status);
  el.append(summary);

  let step: AgentStep | undefined;
  let artifactPath = '';
  openLink.addEventListener('click', event => {
    // Inside <summary>: keep the click from toggling the step row.
    event.preventDefault();
    event.stopPropagation();
    if (artifactPath) handlers.onOpenArtifact?.(artifactPath);
  });
  let detail: HTMLElement | undefined;
  let detailStep: AgentStep | undefined;
  let commandView: ReturnType<typeof createCommandDetail> | undefined;
  function syncDetail(): void {
    if (!el.open || !step || !hasDetail(step)) {
      detail?.remove();
      detail = undefined;
      detailStep = undefined;
      commandView = undefined;
      return;
    }
    if (detail && detailStep === step) return;
    const command = step.info?.command;
    const diff = step.info?.diff;
    const path = step.info?.path;
    let next: HTMLElement;
    if (command) {
      if (!commandView || command !== detailStep?.info?.command) commandView = createCommandDetail(command);
      commandView.update(step.detail, step.state);
      next = commandView.el;
    } else if (diff?.length) {
      commandView = undefined;
      next = detail?.className === 'step-diff' && diff === detailStep?.info?.diff && path === detailStep?.info?.path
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
    // A closing row keeps its detail until the fold has finished shrinking.
    if (el.open) syncDetail();
    else afterFold(syncDetail);
  });

  return {
    el,
    update(next: AgentStep) {
      if (next === step) return;
      step = next;
      if (step.id !== undefined) el.dataset.stepId = String(step.id);
      const state = (Object.hasOwn(stateLabels, step.state) ? step.state : 'done') as StepState;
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
      const fileName = step.kind === 'file' && !((step.info?.files?.length ?? 0) > 1) ? step.info?.path || artifactPath : '';
      if (fileIcon.dataset.file !== fileName) {
        fileIcon.dataset.file = fileName;
        fileIcon.replaceChildren(...(fileName ? [createFileIcon(fileName)] : []));
        fileIcon.hidden = !fileName;
      }
      // A file step shows its file-type icon in place of the operation icon; the kind label still names the operation.
      kindIcon.hidden = Boolean(fileName);
      openLink.hidden = !artifactPath || !handlers.onOpenArtifact || handlers.canOpenArtifact?.() === false;
      openLink.setAttribute('aria-label', `Buka ${artifactPath.split('/').pop() || 'artefak'} di panel`);
      const expandable = hasDetail(step);
      summary.setAttribute('aria-disabled', String(!expandable));
      summary.tabIndex = expandable ? 0 : -1;
      if (!expandable && el.open) el.open = false;
      syncDetail();
    },
  };
}

/**
 * @param rows Rows by step id, shared by the groups of one message so a row keeps its open detail
 *   when its steps move to another group. The owner prunes it.
 */
export function createStepGroup(handlers: StepHandlers, rows: Map<string, StepRow> = new Map()): StepGroup {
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
  const chase = createScrollChase(list);

  let steps: AgentStep[] = [];
  let nameReads = false;
  let inlined = false;
  let openedBefore = false;

  function syncRows(): void {
    // The list scrolls on its own once it is tall; while the agent works it follows the newest row
    // unless the reader has scrolled up inside it.
    const follows = el.dataset.state === 'running'
      && (chase.active() || list.scrollHeight - list.scrollTop - list.clientHeight <= 12);
    steps.forEach((step, index) => {
      let row = rows.get(step.id);
      if (!row) {
        row = createStepRow(handlers);
        rows.set(step.id, row);
      }
      row.update(step);
      const current = list.children[index];
      if (current !== row.el) list.insertBefore(row.el, current ?? null);
    });
    while (list.children.length > steps.length) {
      list.children[steps.length].remove();
    }
    if (follows && list.scrollHeight > list.clientHeight) chase.start();
  }

  el.addEventListener('toggle', () => {
    if (!el.open) return;
    syncRows();
    if (!openedBefore && steps.length === 1 && steps[0].detail) {
      const row = rows.get(steps[0].id);
      if (row) row.el.open = true;
    }
    openedBefore = true;
  });

  return {
    el,
    shows: stepId => el.open && steps.some(step => step.id === stepId),
    keepOpen() {
      openedBefore = true;
      el.open = true;
      syncRows();
    },
    // Task links need the row now, before the asynchronous details toggle event.
    reveal(stepId) {
      const step = steps.find(item => String(item.id) === stepId);
      if (!step) return;
      openedBefore = true;
      el.open = true;
      syncRows();
      return rows.get(step.id)?.el;
    },
    inline(enabled, expanded) {
      if (summary.hidden !== enabled) summary.hidden = enabled;
      // Opened only as the block's plain list; now that it has a header, a closed block starts tidy.
      if (inlined && !enabled && !expanded) el.open = false;
      inlined = enabled;
      if (enabled && expanded && !el.open) {
        el.open = true;
        syncRows();
      }
    },
    update(next, byActivity = false) {
      if (byActivity === nameReads && next.length === steps.length && next.every((step, i) => step === steps[i])) return;
      steps = next;
      nameReads = byActivity;
      const files = changedFiles(steps);
      label.textContent = summarizeSteps(steps, files, nameReads);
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
