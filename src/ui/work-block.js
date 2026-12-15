// Collapsible "work" block: wraps an agent turn's narration and step groups behind one summary row,
// so the chat shows the final answer and the process stays one click away.
import { changedFiles, summarizeSteps, totals } from './step-summary.js';
import { createStats, updateStats } from './step-views.js';
import { createSpinner } from './spinner.js';

/** @param {string} text */
function oneLine(text, max = 80) {
  const line = text.trim().split('\n')[0].trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

export function createWorkBlock() {
  const el = document.createElement('details');
  el.className = 'work-block';

  const summary = document.createElement('summary');
  const spinner = createSpinner({ size: 12, className: 'work-block-spinner' });
  spinner.hidden = true;
  const label = document.createElement('span');
  label.className = 'work-block-label';
  const stats = createStats(0, 0);
  const preview = document.createElement('span');
  preview.className = 'work-block-preview';
  summary.append(spinner, label, stats, preview);

  const body = document.createElement('div');
  body.className = 'work-block-body';
  el.append(summary, body);

  return {
    el,
    body,
    /**
     * @param {import('./state.js').AgentStep[]} steps All steps inside the block.
     * @param {string} current Latest activity (running step or narration), shown while live.
     * @param {boolean} live
     */
    update(steps, current, live) {
      label.textContent = steps.length ? summarizeSteps(steps) : 'Proses kerja';
      const sum = totals(changedFiles(steps));
      updateStats(stats, sum.added, sum.removed);
      spinner.hidden = !live;
      preview.textContent = live && current ? oneLine(current) : '';
      preview.hidden = !preview.textContent;
      el.dataset.state = live ? 'running' : steps.some(step => step.state === 'error') ? 'error' : 'done';
    },
  };
}

export { oneLine };
