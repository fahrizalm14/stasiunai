// Keep the original tool input in the adapter only. The UI receives a redacted preview.
export function bindClaudeControl(state, opts, write, isClosed, onFailure) {
  const pending = new Map();
  state.controlInputs = pending;
  state.interactive = Boolean(opts.onApproval) && !opts.minimal;
  state.respondControl = (requestId, allow, message) => {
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
  opts.onApproval?.(state.respondControl);
}
