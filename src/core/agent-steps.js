import { limitStepDetail } from './agents/common.js';

/** @typedef {Extract<import('./agents/common.js').AgentEvent, {type: 'step'}>} StepEvent */
/** @typedef {Omit<StepEvent, 'type'> & {id: string, textOffset?: number}} RecordedStep */

/**
 * Keep a step at its original position when a later event updates its status or detail.
 * @param {RecordedStep[]} steps
 * @param {StepEvent} event
 * @param {number} textOffset
 * @param {() => string} createId
 */
export function recordAgentStep(steps, event, textOffset, createId) {
  const kind = event.kind || 'tool';
  const title = String(event.title || 'Langkah');
  const detail = limitStepDetail(kind, String(event.detail || ''));
  const state = event.state || 'done';
  const { key, output, info, background, backgroundInterrupted } = event;
  const index = steps.findLastIndex(step =>
    step.kind === kind && (key === undefined
      ? step.key === undefined && step.state === 'running' && step.title === title
      : step.key === key));
  if (index === -1) {
    steps.push({
      id: createId(), kind, title, detail, state, textOffset,
      ...(key === undefined ? {} : { key }), ...(output ? { output } : {}),
      ...(background ? { background } : {}), ...(backgroundInterrupted ? { backgroundInterrupted } : {}),
      ...(info ? { info } : {}),
    });
  } else {
    const previous = steps[index];
    if (previous.state !== 'running' && state === 'running') return;
    const nextInfo = info ?? previous.info;
    const next = { ...previous, detail: detail || previous.detail, state,
      ...(output ? { output } : {}),
      ...(background ? { background } : {}), ...(background && !previous.background ? { title } : {}),
      ...(backgroundInterrupted ? { backgroundInterrupted } : {}),
      ...(nextInfo ? { info: nextInfo } : {}) };
    if (Object.keys(next).some(field => next[field] !== previous[field])) steps[index] = next;
  }
}

/**
 * Resolve any still-running steps when a turn ends so the UI and store stay consistent.
 * @param {RecordedStep[]} steps
 * @param {'done' | 'error' | 'stopped' | string} turnStatus
 * @returns {boolean} True if any step changed.
 */
export function finalizeAgentSteps(steps, turnStatus) {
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
