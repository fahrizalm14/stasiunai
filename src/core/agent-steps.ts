import { limitStepDetail } from './agents/common.js';
import type { RecordedStep, StepEvent } from './types.js';

/**
 * Keep a step at its original position when a later event updates its status or detail.
 */
export function recordAgentStep(
  steps: RecordedStep[],
  event: StepEvent,
  textOffset: number,
  createId: () => string,
): void {
  const kind = event.kind || 'tool';
  const title = String(event.title || 'Langkah');
  const detail = limitStepDetail(kind, String(event.detail || ''));
  const state = event.state || 'done';
  const { key, output, info, app, background, backgroundInterrupted } = event;
  const index = steps.findLastIndex(step =>
    step.kind === kind && (key === undefined
      ? step.key === undefined && step.state === 'running' && step.title === title
      : step.key === key));
  if (index === -1) {
    steps.push({
      id: createId(), kind, title, detail, state, textOffset,
      ...(key === undefined ? {} : { key }), ...(output ? { output } : {}),
      ...(background ? { background } : {}), ...(backgroundInterrupted ? { backgroundInterrupted } : {}),
      ...(info ? { info } : {}), ...(app ? { app } : {}),
    });
  } else {
    const previous = steps[index];
    if (previous.state !== 'running' && state === 'running') return;
    const nextInfo = info ?? previous.info;
    const next: RecordedStep = { ...previous, detail: detail || previous.detail, state,
      ...(output ? { output } : {}),
      ...(background ? { background } : {}), ...(background && !previous.background ? { title } : {}),
      ...(backgroundInterrupted ? { backgroundInterrupted } : {}),
      ...(nextInfo ? { info: nextInfo } : {}), ...(app ? { app } : {}) };
    const changed = (Object.keys(next) as (keyof RecordedStep)[])
      .some(field => next[field] !== previous[field]);
    if (changed) steps[index] = next;
  }
}

/**
 * Resolve any still-running steps when a turn ends so the UI and store stay consistent.
 * @returns True if any step changed.
 */
export function finalizeAgentSteps(steps: RecordedStep[], turnStatus: 'done' | 'error' | 'stopped' | string): boolean {
  const terminalState = turnStatus === 'done' ? 'done' : 'error';
  let changed = false;
  for (let i = 0; i < steps.length; i += 1) {
    if (steps[i]?.state === 'running' && !(turnStatus === 'done' && steps[i].background)) {
      steps[i] = { ...steps[i], state: terminalState };
      changed = true;
    }
  }
  return changed;
}
