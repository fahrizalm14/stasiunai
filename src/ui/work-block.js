// Collapsible "work" block: wraps an agent turn's narration and step groups behind one summary row,
// so the chat shows the final answer and the process stays one click away.
import { changedFiles, summarizeSteps, totals } from './step-summary.js';
import { createStats, updateStats } from './step-views.js';
import { createIcon } from './icons.js';

/** @param {string} text */
function oneLine(text, max = 80) {
  const line = text.trim().split('\n')[0].trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

export function createWorkBlock() {
  const el = document.createElement('details');
  el.className = 'work-block';

  const summary = document.createElement('summary');
  const indicator = document.createElement('span');
  indicator.className = 'work-block-indicator';
  indicator.append(createIcon('list', { size: 15 }));
  const content = document.createElement('span');
  content.className = 'work-block-content';
  const headline = document.createElement('span');
  headline.className = 'work-block-headline';
  const label = document.createElement('span');
  label.className = 'work-block-label';
  const stats = createStats(0, 0);
  const preview = document.createElement('span');
  preview.className = 'work-block-preview';
  preview.hidden = true;
  headline.append(label, stats);
  content.append(headline, preview);
  summary.append(indicator, content, createIcon('chevron-right', { size: 14, className: 'work-block-chevron' }));

  const body = document.createElement('div');
  body.className = 'work-block-body';
  el.append(summary, body);
  let lastSteps = [];
  let failed = false;

  return {
    el,
    body,
    /**
     * @param {import('./state.js').AgentStep[]} steps All steps inside the block.
     * @param {string} current Latest activity (running step or narration), shown while live.
     * @param {boolean} live
     */
    update(steps, current, live) {
      if (!label.textContent || steps.length !== lastSteps.length || steps.some((step, index) => step !== lastSteps[index])) {
        lastSteps = steps;
        const files = changedFiles(steps);
        const summaryText = steps.length ? summarizeSteps(steps, files) : 'Proses kerja';
        if (label.textContent !== summaryText) {
          label.textContent = summaryText;
          label.title = summaryText;
        }
        const sum = totals(files);
        updateStats(stats, sum.added, sum.removed);
        failed = steps.some(step => step.state === 'error');
      }
      const latest = live && current ? oneLine(current) : '';
      if (preview.textContent !== latest) {
        preview.textContent = latest;
        preview.hidden = !latest;
      }
      const state = live ? 'running' : failed ? 'error' : 'done';
      if (el.dataset.state !== state) el.dataset.state = state;
    },
  };
}

export { oneLine };
