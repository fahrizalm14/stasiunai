import type { AgentEvent, AgentId, StepEvent } from '../types.js';
import type { ProcessHandle } from '../../platform/contract.js';
import type { AgentOptions, StreamInput } from './common.js';
import type { DoneEvent, ParseLine, StreamState } from './stream-state.js';
import type { SessionHandle } from '../../platform/sessions.js';

type StreamHandle = ProcessHandle | SessionHandle;
import { bindClaudeControl } from './claude-control.js';
// Drain one-shot and stream-input CLI processes, including work that outlives the reply.
import { failureEvents, lineBuffer, limitEvent, processFailureEvents, quotaError, STOP_GRACE_MS, stopProcess } from './common.js';
import { codexDiagnostics } from './codex-diagnostics.js';
import { createBackgroundSteps } from './background-steps.js';
import { CLI_AUTH_CODE, EMPTY_RESULT_CODE, EMPTY_RESULT_MESSAGE, isCliAuthError } from './turn-errors.js';

export function processEvents(handle: StreamHandle, agent: AgentId, parseLine: ParseLine, opts: AgentOptions,
  release: () => void, state: StreamState, onDone: (() => void) | null = null) {
  const { signal, onBackgroundStep } = opts;
  const lines = lineBuffer();
  const pending: AgentEvent[] = [];
  const late: AgentEvent[] = [];
  const background = createBackgroundSteps();
  const stopper = stopProcess(handle, signal, STOP_GRACE_MS, () => finish(null, null, null, true));
  let hostStopped = false;
  if ('onStopped' in handle && typeof handle.onStopped === 'function') {
    handle.onStopped(() => { hostStopped = true; });
  }
  let stderr = '';
  let truncated = false;
  let closed = false;
  let detached = false;
  let foregroundConsumed = false;
  let gotResult = false;
  let sawOutput = false;
  let sawBackground = false;
  const isInteractive = 'interactive' in handle && handle.interactive === true;
  let wake: (() => void) | undefined;
  let status: DoneEvent['status'] | undefined;
  let reportedError = false;
  let hasLimit = false;
  const notes = new Set<string>();

  function deliverBackground(event: StepEvent) {
    if (!detached) pending.push(event);
    else if (foregroundConsumed) onBackgroundStep?.(event);
    else late.push(event);
  }

  function queue(events: AgentEvent[]) {
    for (const event of events) {
      if (background.handle(event, detached ? null : deliverBackground)) {
        sawBackground = true;
        if (!background.size && gotResult) onDone?.();
        continue;
      }
      if (detached) {
        // The reply has ended; Claude's answer to a finished background task still belongs to this turn.
        if (agent === 'claude') {
          if (foregroundConsumed) onBackgroundStep?.(event);
          else late.push(event);
        }
        continue;
      }
      if (event.type === 'done') {
        status = event.status;
        gotResult = true;
        if (!closed && onDone && sawBackground && status === 'success' && onBackgroundStep) {
          detached = true;
          state.backgroundOnly = true;
          pending.push({ type: 'done', status: reportedError ? 'error' : status });
          if (background.size) opts.onInput?.(null);
          else onDone();
        } else if (!background.size || status !== 'success') onDone?.();
      } else {
        if (event.type === 'info') {
          if (notes.has(event.message)) continue;
          notes.add(event.message);
        }
        if (event.type === 'text' || event.type === 'step') sawOutput = true;
        if (event.type === 'error') reportedError = true;
        if (event.type === 'limit') hasLimit = true;
        pending.push(event);
      }
    }
    wake?.();
  }

  function parse(line: string) {
    try {
      queue(parseLine(line, state));
    } catch {
      if (!reportedError) queue([{
        type: 'error', code: 'EPROTO', message: 'Keluaran agen tidak dapat diproses.',
      }]);
      reportedError = true;
    }
  }

  function finish(code: number | null, exitSignal: string | null, error?: unknown, stopTimedOut = false) {
    if (closed) return;
    closed = true;
    onDone?.();
    stopper.finish();
    release();
    for (const line of lines.flush()) parse(line);
    background.interrupt();
    if (detached) {
      wake?.();
      return;
    }
    if (stopTimedOut) {
      status = 'error';
      queue([{ type: 'error', code: 'ETIMEDOUT', message: 'Host tidak mengonfirmasi proses telah berhenti.' }]);
    } else if (signal?.aborted || hostStopped) status = 'stopped';
    else if (error || code !== 0 || exitSignal) {
      if (status !== 'stopped') {
        status = 'error';
        const diagnostic = agent === 'codex' ? codexDiagnostics(stderr, { failed: true, truncated }).join('\n') : stderr.trim();
        const message = diagnostic || (exitSignal ? `Proses berhenti karena ${exitSignal}.`
          : `Proses keluar dengan kode ${code}.`);
        if (!reportedError) {
          queue(error ? processFailureEvents(agent, error) : failureEvents(agent, { message }));
        } else if (!hasLimit && quotaError('', message)) queue([limitEvent(agent, { status: 'blocked' })]);
      }
    } else if (!reportedError && !gotResult && (agent === 'claude' || isInteractive || !sawOutput)) {
      const diagnostic = agent === 'codex' ? codexDiagnostics(stderr, { failed: true, truncated }).join('\n') : stderr.trim();
      const message = diagnostic || EMPTY_RESULT_MESSAGE;
      status = 'error';
      if (diagnostic && isCliAuthError(agent, undefined, diagnostic)) {
        queue([{ type: 'error', code: CLI_AUTH_CODE, message }]);
      } else {
        queue([{ type: 'error', code: EMPTY_RESULT_CODE, message }]);
      }
    } else if (!reportedError && (status === undefined || status === 'success')) {
      const diagnostics = agent === 'codex' ? codexDiagnostics(stderr, { truncated })
        : stderr.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
      queue(diagnostics.map(message => ({ type: 'info', message })));
    }
    pending.push({ type: 'done', status: status === 'stopped' ? status
      : reportedError ? 'error' : status ?? 'success' });
    wake?.();
  }

  handle.onOutput('stdout', chunk => {
    if (!closed) for (const line of lines.push(chunk)) parse(line);
  });
  handle.onOutput('stderr', chunk => {
    const output = stderr + chunk;
    if (output.length > 32_768) truncated = true;
    stderr = output.slice(-32_768);
  });
  handle.onExit((code, exitSignal) => finish(code, exitSignal));
  handle.onError(error => finish(null, null, error));

  return {
    async *[Symbol.asyncIterator]() {
      try {
        while ((!closed && !detached) || pending.length) {
          if (!pending.length) await new Promise<void>(resolve => { wake = resolve; });
          wake = undefined;
          for (const event of pending.splice(0)) yield event;
        }
      } finally {
        foregroundConsumed = true;
        for (const event of late.splice(0)) onBackgroundStep?.(event);
        if (!closed && !detached) stopper.stop();
      }
    },
  };
}

/**
 * Keep stdin open while the turn runs so the user can add messages; the agent reads them after its
 * current tool calls. stdin closes on the final result (the parser holds it back while sent messages
 * are unread), so the process exits like a one-shot turn.
 */
export function streamingTurn(handle: StreamHandle, agent: AgentId, parseLine: ParseLine, opts: AgentOptions,
  release: () => void, state: StreamState, input: StreamInput) {
  let open = true;
  state.pendingInput = [];
  const close = () => {
    if (!open) return;
    open = false;
    opts.onInput?.(null);
    opts.onApproval?.(null);
    state.respondControl = null;
    void Promise.resolve().then(() => handle.end()).catch(() => {});
  };
  const events = processEvents(handle, agent, parseLine, opts, release, state, close);
  const write = (text: string) => Promise.resolve().then(() => handle.write(text));
  void write(input.initial).catch(close);
  if (agent === 'claude') bindClaudeControl(state, opts, write, () => !open, close);
  opts.onInput?.((text, id) => {
    if (!open || state.backgroundOnly || opts.signal?.aborted || typeof text !== 'string' || !text.trim()) return false;
    state.pendingInput?.push({ id, text });
    void write(input.encode(text)).catch(close);
    return true;
  });
  opts.signal?.addEventListener('abort', close, { once: true });
  return events;
}
