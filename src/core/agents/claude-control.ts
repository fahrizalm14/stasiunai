import type { AgentOptions } from './common.js';
import type { StreamState } from './stream-state.js';
import { record as object, text, type CliRecord } from './cli-data.js';
import { isWriteTool, permissionPreset } from './common.js';
import { commandTargetsOutside } from '../command-grant.js';
import { isInsidePath, normalizeAbsolutePath } from '../scoped-files.js';

/**
 * Auto runs without prompts except for what the user must still decide: Claude Code's built-in safety guard
 * (`safetyCheck`, such as `.git/config`), and in write-limited chats (`protectWrites`), writes or commands
 * targeting paths outside the chat's writable folders.
 */
function autoAllows(opts: AgentOptions, tool: string, request: CliRecord) {
  if (request.decision_reason_type === 'safetyCheck') return false;
  if (!opts.protectWrites) return true;
  const roots = [opts.cwd, ...(opts.additionalDirs ?? []), opts.artifactOutput].map(normalizeAbsolutePath).filter(Boolean);
  const blocked = text(request.blocked_path);
  const shellTool = /^(Bash|Monitor)$/.test(tool);
  if (blocked && (isWriteTool(tool) || shellTool)) {
    const path = normalizeAbsolutePath(blocked);
    if (!path || !roots.some(root => path === root || isInsidePath(root, path))) return false;
  }
  if (shellTool) {
    const command = text(object(request.input ?? request.tool_input).command);
    if (commandTargetsOutside(command, opts.cwd, roots)) return false;
  }
  return true;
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
  const isAuto = !opts.minimal && permissionPreset(opts.permission) === 'edit';
  state.allowsControl = isAuto ? (tool, request) => autoAllows(opts, tool, request) : undefined;
  opts.onApproval?.(respond);
}
