import { normalizeTodos as sharedNormalizeTodos, planStep as sharedPlanStep } from '../plans.js';
import { array, record } from './cli-data.js';
import type { StepEvent } from '../types.js';

// Keep the same plan serialization and metadata sanitization as the UI.
export function normalizeTodos(items: unknown, options?: { inferCurrent?: boolean }) {
  if (!Array.isArray(items)) return undefined;
  // Preserve the shorthand text rows and only pass scalar statuses and task IDs to the shared parser.
  return sharedNormalizeTodos(array(items).map(item => {
    if (typeof item === 'string') return item;
    const { status, state, taskId, ...fields } = record(item);
    return { ...fields,
      status: typeof status === 'string' ? status : undefined,
      state: typeof state === 'string' ? state : undefined,
      taskId: typeof taskId === 'string' || typeof taskId === 'number' ? taskId : undefined,
    };
  }), options);
}

export function planStep(todos: unknown, sessionId?: string): StepEvent {
  const event = sharedPlanStep(todos, sessionId);
  return { ...event, type: 'step', kind: 'plan', state: 'running' };
}
