// One-shot text task on a cheap model (handoff summaries, memory extraction). Never writes files.
// Every attempt is reported to `onRecord` with its status and whatever usage the CLI reported.

import { startAgentTurn } from './agents.js';
import { USAGE_KEYS, type AttemptRecord, type UsageKey } from '../core/usage-ledger.js';
import type { Platform } from '../platform/contract.js';
import type { AgentEvent } from '../core/types.js';
import type { AgentId } from './state.js';

export const INTERNAL_TASK_SETTING = 'internalTask';

export interface InternalTaskConfig {
  agent: AgentId;
  model?: string;
  effort?: string;
}

export interface InternalTaskMeta {
  kind?: string;
  conversationId?: string | null;
}

export type InternalTask = (prompt: string, signal?: AbortSignal, meta?: InternalTaskMeta) => Promise<string>;

export interface InternalTaskDeps {
  getPlatform: () => Platform | null;
  getConfig?: () => Promise<Partial<InternalTaskConfig> | undefined>;
  isDemo?: () => boolean;
  start?: typeof startAgentTurn;
  onRecord?: (record: Readonly<AttemptRecord>) => void;
  timeoutMs?: number;
}

export const DEFAULT_INTERNAL_TASK: InternalTaskConfig = { agent: 'codex', model: 'gpt-reserve', effort: 'low' };
const TIMEOUT_MS = 90_000;

export function createInternalTask({
  getPlatform, getConfig = async () => DEFAULT_INTERNAL_TASK, isDemo = () => false,
  start = startAgentTurn, onRecord = () => {}, timeoutMs = TIMEOUT_MS,
}: InternalTaskDeps): InternalTask {
  return async (prompt, signal, meta = {}) => {
    const platform = getPlatform();
    if (!platform) throw new Error('Platform belum siap.');
    // The saved setting is read as data; an unknown agent fails inside startAgentTurn and is recorded as an error.
    const { agent, model, effort } = { ...DEFAULT_INTERNAL_TASK, ...await getConfig() };
    const record: AttemptRecord = {
      kind: meta.kind ?? 'other', conversationId: meta.conversationId ?? null,
      agent, model: model ?? null, effort: effort ?? null,
      status: 'error', reportedUsage: false, durationMs: 0,
      inputTokens: null, outputTokens: null, cacheReadTokens: null, cacheWriteTokens: null, thinkingTokens: null,
    };
    const started = Date.now();
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs);
    let text = '';
    try {
      const stream = start(platform, agent, {
        prompt, model, effort, permission: 'read-only', cwd: '~', minimal: true,
        signal: signal ? AbortSignal.any([signal, controller.signal]) : controller.signal,
      }, isDemo());
      for await (const event of stream as AsyncIterable<AgentEvent | null | undefined>) {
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
      onRecord(Object.freeze({ ...record }));
    }
  };
}

/** Add one usage event to an attempt. Only keys the CLI reported become numbers. */
function addUsage(record: AttemptRecord, event: Extract<AgentEvent, { type: 'usage' }>): void {
  record.reportedUsage = true;
  for (const key of USAGE_KEYS as readonly UsageKey[]) {
    const value: unknown = event[key];
    if (typeof value === 'number' && Number.isFinite(value)) record[key] = (record[key] ?? 0) + value;
  }
}
