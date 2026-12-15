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
  const detail = String(event.detail || '');
  const state = event.state || 'done';
  const index = steps.findLastIndex(step =>
    step.state === 'running' && step.kind === kind && step.title === title);
  if (index === -1) {
    steps.push({ id: createId(), kind, title, detail, state, textOffset });
  } else {
    const previous = steps[index];
    steps[index] = { ...previous, detail: detail || previous.detail, state };
  }
}
