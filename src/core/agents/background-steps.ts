import type { AgentEvent, StepEvent } from '../types.js';

/** Keep process-scoped task identities attached to the turn that launched them. */
export function createBackgroundSteps() {

  const running = new Map<string, {step: StepEvent; deliver: (step: StepEvent) => void}>();

  return {
    get size() { return running.size; },

    handle(event: AgentEvent, deliver: ((step: StepEvent) => void) | null = null) {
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
