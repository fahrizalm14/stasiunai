import type { AgentOptions } from './common.js';
import type { StreamState } from './stream-state.js';

// Keep the original tool input in the adapter only. The UI receives a redacted preview.
export function bindClaudeControl(state: StreamState, opts: AgentOptions, write: (data: string) => Promise<void>,
  isClosed: () => boolean, onFailure?: ((error: unknown) => void) | null) {
  const pending = new Map<string, unknown>();
  state.controlInputs = pending;
  state.interactive = Boolean(opts.onApproval) && !opts.minimal;
  const respond: NonNullable<Parameters<NonNullable<AgentOptions['onApproval']>>[0]> = (requestId, allow, message) => {
    if (isClosed() || opts.signal?.aborted || !pending.has(requestId)) return false;
    const input = pending.get(requestId);
    pending.delete(requestId);
    const response = allow === true
      ? { behavior: 'allow', updatedInput: input }
      : { behavior: 'deny', message: message || 'Tindakan ditolak dari StasiunAI.' };
    const record = { type: 'control_response', response: { subtype: 'success', request_id: requestId, response } };
    void Promise.resolve().then(() => write(JSON.stringify(record) + '\n')).catch(onFailure);
    return true;
  };
  state.respondControl = respond;
  opts.onApproval?.(respond);
}
