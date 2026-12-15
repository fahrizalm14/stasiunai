// One-shot text task on a cheap model (handoff summaries, memory extraction). Never writes files.

import { startAgentTurn } from './agents.js';

export const INTERNAL_TASK_SETTING = 'internalTask';
export const DEFAULT_INTERNAL_TASK = { agent: 'codex', model: 'gpt-reserve', effort: 'low' };
const TIMEOUT_MS = 90_000;

/**
 * @param {{
 *   getPlatform: () => import('../platform/contract.js').Platform | null,
 *   getConfig?: () => Promise<{agent: string, model?: string, effort?: string}>,
 *   isDemo?: () => boolean,
 *   start?: typeof startAgentTurn,
 * }} deps
 * @returns {(prompt: string) => Promise<string>}
 */
export function createInternalTask({ getPlatform, getConfig = async () => DEFAULT_INTERNAL_TASK, isDemo = () => false, start = startAgentTurn }) {
  return async (prompt, signal) => {
    const platform = getPlatform();
    if (!platform) throw new Error('Platform belum siap.');
    const { agent, model, effort } = { ...DEFAULT_INTERNAL_TASK, ...await getConfig() };
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
    try {
      const stream = start(platform, agent, {
        prompt, model, effort, permission: 'read-only', cwd: '~', minimal: true,
        signal: signal ? AbortSignal.any([signal, controller.signal]) : controller.signal,
      }, isDemo());
      let text = '';
      for await (const event of stream) {
        if (event?.type === 'text' && typeof event.delta === 'string') text += event.delta;
        else if (event?.type === 'error') throw new Error(event.message || 'Tugas internal gagal.');
        else if (event?.type === 'done' && event.status !== 'success') throw new Error('Tugas internal tidak selesai.');
      }
      return text;
    } finally {
      clearTimeout(timer);
    }
  };
}
