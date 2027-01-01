import type { AgentOptions } from './common.js';
import type { StreamState } from './stream-state.js';
import { asksToLeaveSandbox } from './claude-sandbox.js';
import { text, type CliRecord } from './cli-data.js';
import { isWriteTool } from './common.js';
import { isInsidePath, normalizeAbsolutePath } from '../scoped-files.js';

/**
 * Sandboxed Auto runs in the CLI's default mode, which asks about every tool. Auto keeps working without prompts
 * except for what the user must decide: the CLI's safety guard, writes outside the chat's folders, and shell
 * commands (the CLI already allows the sandboxed ones, so a prompt means that one of its guards wants an answer).
 */
function autoAllows(opts: AgentOptions, tool: string, request: CliRecord) {
  if (/^(Bash|Monitor)$/.test(tool) || request.decision_reason_type === 'safetyCheck') return false;
  const blocked = text(request.blocked_path);
  if (!blocked || !isWriteTool(tool)) return true;
  const path = normalizeAbsolutePath(blocked);
  return Boolean(path) && [opts.cwd, ...(opts.additionalDirs ?? []), opts.artifactOutput].map(normalizeAbsolutePath)
    .some(root => Boolean(root) && (path === root || isInsidePath(root, path)));
}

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
  state.allowsControl = asksToLeaveSandbox(opts) ? (tool, request) => autoAllows(opts, tool, request) : undefined;
  opts.onApproval?.(respond);
}
