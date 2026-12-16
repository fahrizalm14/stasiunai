/** @typedef {Extract<import('./common.js').AgentEvent, {type: 'step'}>} StepEvent */

/** Keep process-scoped task identities attached to the turn that launched them. */
export function createBackgroundSteps() {
  /** @type {Map<string, {step: StepEvent, deliver: (step: StepEvent) => void}>} */
  const running = new Map();

  return {
    get size() { return running.size; },
    /** @param {import('./common.js').AgentEvent} event @param {((step: StepEvent) => void) | null} deliver */
    handle(event, deliver = null) {
      if (event.type !== 'step' || !event.background || !event.key) return false;
      const owner = running.get(event.key)?.deliver ?? deliver;
      if (!owner) return true;
      if (event.state === 'running') running.set(event.key, { step: event, deliver: owner });
      else running.delete(event.key);
      owner(event);
      return true;
    },
    interrupt() {
      const pending = [...running.values()];
      running.clear();
      for (const { step, deliver } of pending) {
        deliver({ ...step, state: 'error', backgroundInterrupted: true,
          detail: [step.detail, 'Proses CLI berakhir sebelum status akhir dilaporkan.'].filter(Boolean).join('\n\n') });
      }
    },
  };
}
