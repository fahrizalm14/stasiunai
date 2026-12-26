import { t } from '../core/i18n/index.js';
// Collapsible "work" block: wraps an agent turn's narration and step groups behind one summary row,
// so the chat shows the final answer and the process stays one click away.
import { changedFiles, summarizeSteps, totals } from './step-summary.js';
import { createStats, updateStats } from './step-views.js';
import { createIcon } from './icons.js';
import { createDotMatrix } from './spinner.js';
import { formatDuration } from './time.js';
import type { AgentStep } from './state.js';

export interface WorkBlockOptions {
  /** Turn start time for the live elapsed counter. */
  startedAt?: number;
}

export interface WorkBlock {
  el: HTMLDetailsElement;
  body: HTMLDivElement;
  /**
   * @param steps All steps inside the block.
   * @param current Latest activity (running step or narration), shown while live.
   * @param live Whether the turn is still running.
   * @param background A task is still running after the reply finished.
   */
  update(steps: AgentStep[], current: string, live: boolean, background?: boolean): void;
  cleanup(): void;
}

function oneLine(text: string, max = 80): string {
  const line = text.trim().split('\n')[0].trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

export function createWorkBlock(options: WorkBlockOptions = {}): WorkBlock {
  const el = document.createElement('details');
  el.className = 'work-block';

  const summary = document.createElement('summary');
  const indicator = document.createElement('span');
  indicator.className = 'work-block-indicator';
  const listIcon = createIcon('list', { size: 15, className: 'work-block-icon' });
  const spinner = createDotMatrix({ className: 'work-block-spinner' });
  indicator.append(listIcon);
  const content = document.createElement('span');
  content.className = 'work-block-content';
  const headline = document.createElement('span');
  headline.className = 'work-block-headline';
  const label = document.createElement('span');
  label.className = 'work-block-label';
  const stats = createStats(0, 0);
  const duration = document.createElement('span');
  duration.className = 'work-block-duration';
  duration.hidden = true;
  const preview = document.createElement('span');
  preview.className = 'work-block-preview';
  preview.hidden = true;
  headline.append(label, stats, duration);
  content.append(headline, preview);
  summary.append(indicator, content, createIcon('chevron-right', { size: 14, className: 'work-block-chevron' }));

  const body = document.createElement('div');
  body.className = 'work-block-body';
  el.append(summary, body);
  let lastSteps: AgentStep[] = [];
  let failed = false;
  let indicatorLive = false;
  let timer: ReturnType<typeof setInterval> | null = null;
  const startedAt = Number.isFinite(options.startedAt) && (options.startedAt ?? 0) > 0 ? (options.startedAt ?? 0) : 0;

  function stopTimer(): void {
    if (!timer) return;
    clearInterval(timer);
    timer = null;
  }

  function syncTimer(live: boolean): void {
    if (!live || !startedAt) {
      duration.hidden = true;
      duration.textContent = '';
      stopTimer();
      return;
    }
    duration.hidden = false;
    duration.textContent = formatDuration(Date.now() - startedAt);
    if (timer) return;
    timer = setInterval(() => {
      duration.textContent = formatDuration(Date.now() - startedAt);
    }, 1_000);
  }

  return {
    el,
    body,
    update(steps, current, live, background = false) {
      if (!label.textContent || steps.length !== lastSteps.length || steps.some((step, index) => step !== lastSteps[index])) {
        lastSteps = steps;
        const files = changedFiles(steps);
        const summaryText = steps.length ? summarizeSteps(steps, files) : t('chat.ui.39');
        if (label.textContent !== summaryText) {
          label.textContent = summaryText;
          label.title = summaryText;
        }
        const sum = totals(files);
        updateStats(stats, sum.added, sum.removed);
        failed = steps.some(step => step.state === 'error');
      }
      const liveNow = Boolean(live || background);
      const latest = liveNow && current ? oneLine(current) : '';
      // The old text stays while the line shrinks away; an empty line would lose its height at once.
      if (latest && preview.textContent !== latest) preview.textContent = latest;
      if (preview.hidden === Boolean(latest)) preview.hidden = !latest;
      if (indicatorLive !== liveNow) {
        indicatorLive = liveNow;
        indicator.replaceChildren(liveNow ? spinner : listIcon);
      }
      syncTimer(live);
      const state = liveNow ? 'running' : failed ? 'error' : 'done';
      if (el.dataset.state !== state) el.dataset.state = state;
    },
    cleanup() {
      stopTimer();
    },
  };
}

export { oneLine };
