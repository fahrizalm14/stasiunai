// One-shot text task on a cheap model (handoff summaries, memory extraction). Never writes files.
// Every attempt is reported to `onRecord` with its status and whatever usage the CLI reported.

import { startAgentTurn } from './agents.js';
import { USAGE_KEYS } from '../core/usage-ledger.js';

export const INTERNAL_TASK_SETTING = 'internalTask';
export const DEFAULT_INTERNAL_TASK = { agent: 'codex', model: 'gpt-reserve', effort: 'low' };
const TIMEOUT_MS = 90_000;

/**
 * @param {{
 *   getPlatform: () => import('../platform/contract.js').Platform | null,
 *   getConfig?: () => Promise<{agent: string, model?: string, effort?: string}>,
 *   isDemo?: () => boolean,
 *   start?: typeof startAgentTurn,
 *   onRecord?: (record: import('../core/usage-ledger.js').AttemptRecord) => void,
 *   timeoutMs?: number,
 * }} deps
 * @returns {(prompt: string, signal?: AbortSignal, meta?: {kind?: string, conversationId?: string|null}) => Promise<string>}
 */
export function createInternalTask({
  getPlatform, getConfig = async () => DEFAULT_INTERNAL_TASK, isDemo = () => false,
  start = startAgentTurn, onRecord = () => {}, timeoutMs = TIMEOUT_MS,
}) {
  return async (prompt, signal, meta = {}) => {
    const platform = getPlatform();
    if (!platform) throw new Error('Platform belum siap.');
    const { agent, model, effort } = { ...DEFAULT_INTERNAL_TASK, ...await getConfig() };
    const record = {
      kind: meta.kind ?? 'other', conversationId: meta.conversationId ?? null,
      agent, model: model ?? null, effort: effort ?? null,
      status: 'error', reportedUsage: false, durationMs: 0,
      ...Object.fromEntries(USAGE_KEYS.map(key => [key, null])),
    };
    const started = Date.now();
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs);
    let text = '';
    try {
      const stream = start(platform, /** @type {any} */ (agent), {
        prompt, model, effort: /** @type {any} */ (effort), permission: 'read-only', cwd: '~', minimal: true,
        signal: signal ? AbortSignal.any([signal, controller.signal]) : controller.signal,
      }, isDemo());
      for await (const event of stream) {
        if (event?.type === 'usage') addUsage(record, event);
        else if (event?.type === 'text' && typeof event.delta === 'string') text += event.delta;
        else if (event?.type === 'error') throw new Error(event.message || 'Tugas internal gagal.');
        else if (event?.type === 'done' && event.status !== 'success') throw new Error('Tugas internal tidak selesai.');
      }
      if (signal?.aborted || controller.signal.aborted) throw new Error('Tugas internal dihentikan.');
      record.status = text.trim() ? 'success' : 'empty';
      return text;
    } catch (error) {
      record.status = signal?.aborted ? 'cancelled' : timedOut ? 'timeout' : 'error';
      if (record.status === 'timeout') throw new DOMException('Tugas internal dihentikan karena batas waktu.', 'TimeoutError');
      throw error;
    } finally {
      clearTimeout(timer);
      record.durationMs = Date.now() - started;
      onRecord(/** @type {any} */ (Object.freeze({ ...record })));
    }
  };
}

/** Add one usage event to an attempt. Only keys the CLI reported become numbers. */
function addUsage(record, event) {
  record.reportedUsage = true;
  for (const key of USAGE_KEYS) {
    if (Number.isFinite(event[key])) record[key] = (record[key] ?? 0) + event[key];
  }
}
