import { bindClaudeControl } from './claude-control.js';
// Warm process pool for stream-json agents (agy, claude): keeps an idle process alive between
// turns of the same session so turn 2+ skips CLI startup completely.

import { failureEvents, lineBuffer, limitEvent, claudeAsks, quotaError, STOP_GRACE_MS, stopProcess } from './common.js';
import { createBackgroundSteps } from './background-steps.js';

export const DEFAULT_WARM_IDLE_MS = 5 * 60_000;
export const DEFAULT_PREWARM_IDLE_MS = 60_000;
const MAX_WARM_PER_PLATFORM = 2;

/**
 * @typedef {{
 *   handle: import('../../platform/contract.js').ProcessHandle,
 *   agent: string,
 *   key: string,
 *   sessionId: string | null,
 *   prewarmed?: boolean,
 *   lines: ReturnType<typeof lineBuffer>,
 *   closed: boolean,
 *   stderr: string,
 *   active: null | { onLine: (line: string) => void, onExit: (code: number|null, signal: string|null, error?: any) => void },
 *   onIdleLine: null | ((line: string) => void),
 *   background: ReturnType<typeof createBackgroundSteps>,
 *   parserTasks: Record<string, Map<any, any> | Set<any>>,
 *   idleTimer: ReturnType<typeof setTimeout> | null,
 *   lastUsed: number,
 * }} WarmEntry
 */

/** @type {WeakMap<object, Set<WarmEntry>>} */
const pools = new WeakMap();

/** @param {object} platform */
function poolOf(platform) {
  let set = pools.get(platform);
  if (!set) {
    set = new Set();
    pools.set(platform, set);
  }
  return set;
}

/** @param {string} agent @param {string} cwd @param {import('./common.js').AgentOptions} opts */
export function warmPoolKey(agent, cwd, opts) {
  return JSON.stringify([
    agent,
    cwd,
    opts.model ?? '',
    opts.effort ?? '',
    opts.permission ?? 'workspace-write',
    Boolean(opts.remote),
    opts.project ?? '',
    Boolean(opts.protectWrites),
    opts.mcpServers ?? [],
    opts.artifactOutput ?? '',
    agent === 'claude' && claudeAsks(opts),
  ]);
}

/** @param {object} platform @param {WarmEntry} entry */
function disposeEntry(platform, entry) {
  if (entry.idleTimer !== null) {
    clearTimeout(entry.idleTimer);
    entry.idleTimer = null;
  }
  pools.get(platform)?.delete(entry);
  entry.background.interrupt();
  if (!entry.closed) {
    entry.closed = true;
    void Promise.resolve().then(() => entry.handle.end()).catch(() => {});
  }
}

/**
 * Close all warm idle processes for a platform (or those matching a predicate).
 * @param {object} platform
 * @param {(entry: WarmEntry) => boolean} [predicate]
 */
export function closeWarmProcesses(platform, predicate = () => true) {
  const set = pools.get(platform);
  if (!set) return;
  for (const entry of [...set]) {
    if (!entry.active && predicate(entry)) disposeEntry(platform, entry);
  }
}

/**
 * Whether an alive idle entry already matches the given config + sessionId (or pre-warmed key).
 * @param {object} platform @param {string} key @param {string | undefined} sessionId
 * @returns {boolean}
 */
export function hasWarmEntry(platform, key, sessionId) {
  const set = pools.get(platform);
  if (!set) return false;
  for (const entry of set) {
    if (entry.closed || entry.active || entry.key !== key) continue;
    if (sessionId ? entry.sessionId === sessionId : entry.prewarmed) return true;
  }
  return false;
}

/**
 * Take a matching warm idle process for the given config + sessionId (or a pre-warmed fresh process), if available.
 * @param {object} platform @param {string} key @param {string | undefined} sessionId
 * @returns {WarmEntry | null}
 */
export function takeWarmEntry(platform, key, sessionId) {
  const set = pools.get(platform);
  if (!set) return null;
  for (const entry of [...set]) {
    if (entry.closed || entry.active) continue;
    if (sessionId) {
      if (entry.key === key && entry.sessionId === sessionId) {
        if (entry.idleTimer !== null) {
          clearTimeout(entry.idleTimer);
          entry.idleTimer = null;
        }
        set.delete(entry);
        return entry;
      }
      // Same session with changed settings (model/effort/permission/cwd): retire the stale process.
      if (entry.sessionId === sessionId && !entry.background.size) disposeEntry(platform, entry);
    } else if (entry.prewarmed && entry.key === key) {
      if (entry.idleTimer !== null) {
        clearTimeout(entry.idleTimer);
        entry.idleTimer = null;
      }
      set.delete(entry);
      return entry;
    }
  }
  return null;
}

/**
 * Park a pre-warmed process before its first turn. Captures any early `init` session ID while idle
 * and keeps at most one pre-warmed slot per platform.
 * @param {object} platform @param {WarmEntry} entry @param {Function} parseLine @param {number} [idleMs]
 */
export function parkPrewarmEntry(platform, entry, parseLine, idleMs = DEFAULT_PREWARM_IDLE_MS) {
  if (entry.closed) {
    disposeEntry(platform, entry);
    return;
  }
  entry.prewarmed = true;
  const idleState = {};
  entry.onIdleLine = line => {
    try {
      for (const event of parseLine(line, idleState)) {
        if (event.type === 'session' && event.sessionId) entry.sessionId = event.sessionId;
      }
    } catch { /* Ignore diagnostics while pre-warming. */ }
  };
  const set = poolOf(platform);
  for (const existing of [...set]) {
    if (existing !== entry && existing.prewarmed && !existing.active && !existing.background.size) {
      disposeEntry(platform, existing);
    }
  }
  if (entry.idleTimer !== null) clearTimeout(entry.idleTimer);
  entry.lastUsed = Date.now();
  entry.stderr = '';
  set.add(entry);
  while (set.size > MAX_WARM_PER_PLATFORM) {
    const oldest = [...set].filter(candidate => !candidate.background.size && candidate !== entry)
      .sort((a, b) => a.lastUsed - b.lastUsed)[0];
    if (!oldest) break;
    disposeEntry(platform, oldest);
  }
  entry.idleTimer = setTimeout(() => disposeEntry(platform, entry), idleMs);
  entry.idleTimer.unref?.();
}

/**
 * Park an alive process in the warm pool with an idle timeout and LRU cap.
 * @param {object} platform @param {WarmEntry} entry @param {number} [idleMs]
 */
function parkWarmEntry(platform, entry, idleMs = DEFAULT_WARM_IDLE_MS) {
  if (entry.closed || !entry.sessionId) {
    disposeEntry(platform, entry);
    return;
  }
  const set = poolOf(platform);
  if (entry.idleTimer !== null) clearTimeout(entry.idleTimer);
  entry.idleTimer = null;
  entry.lastUsed = Date.now();
  entry.stderr = '';
  set.add(entry);
  while (set.size > MAX_WARM_PER_PLATFORM) {
    const oldest = [...set].filter(candidate => !candidate.background.size && candidate !== entry)
      .sort((a, b) => a.lastUsed - b.lastUsed)[0];
    if (!oldest) break;
    disposeEntry(platform, oldest);
  }
  if (entry.background.size) return;
  entry.idleTimer = setTimeout(() => disposeEntry(platform, entry), idleMs);
  entry.idleTimer.unref?.();
}

/**
 * Wrap a freshly spawned process handle into a multiplexed WarmEntry.
 * @param {object} platform @param {import('../../platform/contract.js').ProcessHandle} handle
 * @param {string} agent @param {string} key @param {string | null} sessionId
 * @returns {WarmEntry}
 */
export function createWarmEntry(platform, handle, agent, key, sessionId) {
  /** @type {WarmEntry} */
  const entry = {
    handle, agent, key, sessionId,
    lines: lineBuffer(),
    closed: false,
    stderr: '',
    active: null,
    onIdleLine: null,
    background: createBackgroundSteps(),
    parserTasks: {
      backgroundTools: new Map(), backgroundTaskKeys: new Map(), backgroundCommands: new Set(),
      observedAgyInputs: new Set(), subagentSteps: new Map(), subagentText: new Map(),
    },
    idleTimer: null,
    lastUsed: Date.now(),
  };

  handle.onOutput('stdout', chunk => {
    if (entry.closed) return;
    for (const line of entry.lines.push(chunk)) {
      if (entry.active) entry.active.onLine(line);
      else entry.onIdleLine?.(line);
    }
  });
  handle.onOutput('stderr', chunk => {
    entry.stderr = (entry.stderr + chunk).slice(-32_768);
  });
  handle.onExit((code, exitSignal) => {
    entry.closed = true;
    pools.get(platform)?.delete(entry);
    if (entry.idleTimer !== null) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }
    const active = entry.active;
    entry.active = null;
    if (!active) for (const line of entry.lines.flush()) entry.onIdleLine?.(line);
    active?.onExit(code, exitSignal);
    entry.background.interrupt();
  });
  handle.onError(error => {
    entry.closed = true;
    pools.get(platform)?.delete(entry);
    if (entry.idleTimer !== null) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }
    const active = entry.active;
    entry.active = null;
    active?.onExit(null, null, error);
    entry.background.interrupt();
  });

  return entry;
}

/**
 * Run a single turn over a WarmEntry, keeping the underlying process alive on clean success.
 * @param {object} platform @param {WarmEntry} entry @param {Function} parseLine
 * @param {import('./common.js').AgentOptions} opts @param {() => void} release
 * @param {Record<string, any>} state @param {{ initial: string, encode: (text: string) => string }} input
 */
export function runWarmTurn(platform, entry, parseLine, opts, release, state, input) {
  const pending = [];
  let wake;
  let finished = false;
  let status;
  let reportedError = false;
  let hasLimit = false;
  const notes = new Set();
  const late = [];
  let foregroundConsumed = false;
  const wasPrewarmed = Boolean(entry.prewarmed);
  entry.prewarmed = false;
  state.pendingInput = [];
  Object.assign(state, entry.parserTasks);
  if (wasPrewarmed && entry.sessionId) {
    state.sessionId = entry.sessionId;
    pending.push({ type: 'session', sessionId: entry.sessionId });
  }
  if (!wasPrewarmed && entry.agent === 'claude' && entry.onIdleLine) state.awaitingPromptEcho = opts.prompt;
  if (!wasPrewarmed && entry.agent === 'agy' && entry.onIdleLine) {
    state.awaitingUserInput = true;
    state.parentConversation = entry.sessionId;
  }
  entry.onIdleLine = null;

  const stopper = stopProcess(entry.handle, opts.signal, STOP_GRACE_MS, () => {
    complete(null, null, null, true);
  });

  function queue(events) {
    for (const event of events) {
      if (entry.background.handle(event, deliverBackground)) continue;
      if (event.type === 'session' && event.sessionId) entry.sessionId = event.sessionId;
      if (event.type === 'done') {
        status = event.status;
        if (event.status === 'success' && !reportedError && !opts.signal?.aborted) {
          finishTurn(true);
          return;
        }
        finishTurn(false);
        return;
      }
      if (event.type === 'info') {
        if (notes.has(event.message)) continue;
        notes.add(event.message);
      }
      if (event.type === 'error') reportedError = true;
      if (event.type === 'limit') hasLimit = true;
      pending.push(event);
    }
    wake?.();
  }

  function deliverBackground(event) {
    if (finished) {
      if (foregroundConsumed) opts.onBackgroundStep?.(event);
      else late.push(event);
    }
    else {
      pending.push(event);
      wake?.();
    }
  }

  function deliverLate(event) {
    if (foregroundConsumed) opts.onBackgroundStep?.(event);
    else late.push(event);
  }

  function finishTurn(keepWarm) {
    if (finished) return;
    finished = true;
    stopper.finish();
    opts.onInput?.(null);
    opts.onApproval?.(null);
    state.respondControl = null;
    state.interactive = false;
    entry.active = null;
    release();
    if (keepWarm && !entry.closed && entry.sessionId) {
      state.backgroundOnly = true;
      // Nobody can answer a background task's prompt after the turn; deny it so the CLI never waits.
      if (entry.agent === 'claude') state.respondControl = (requestId, _allow, message) => {
        const response = { behavior: 'deny', message };
        const record = { type: 'control_response', response: { subtype: 'success', request_id: requestId, response } };
        void Promise.resolve().then(() => entry.handle.write(`${JSON.stringify(record)}\n`)).catch(() => {});
      };
      entry.onIdleLine = line => {
        const hadBackground = Boolean(entry.background.size);
        try {
          for (const event of parseLine(line, state)) {
            if (!entry.background.handle(event) && entry.agent === 'claude') deliverLate(event);
          }
        } catch { /* An idle diagnostic must not affect the next user turn. */ }
        if (!entry.closed && hadBackground && !entry.background.size) {
          parkWarmEntry(platform, entry, opts.warmIdleMs ?? DEFAULT_WARM_IDLE_MS);
        }
      };
      parkWarmEntry(platform, entry, opts.warmIdleMs ?? DEFAULT_WARM_IDLE_MS);
    } else {
      disposeEntry(platform, entry);
    }
    pending.push({
      type: 'done',
      status: status === 'stopped' ? 'stopped' : reportedError ? 'error' : status ?? 'success',
    });
    wake?.();
  }

  function complete(code, exitSignal, error, stopTimedOut = false) {
    if (finished) return;
    for (const line of entry.lines.flush()) {
      try { queue(parseLine(line, state)); } catch { /* ignore flush errors on exit */ }
      if (finished) return;
    }
    if (stopTimedOut) {
      status = 'error';
      queue([{ type: 'error', code: 'ETIMEDOUT', message: 'Host tidak mengonfirmasi proses telah berhenti.' }]);
    } else if (opts.signal?.aborted) {
      status = 'stopped';
    } else if (error || code !== 0 || exitSignal) {
      if (status !== 'stopped') {
        status = 'error';
        const message = entry.stderr.trim() || (exitSignal ? `Proses berhenti karena ${exitSignal}.`
          : `Proses keluar dengan kode ${code}.`);
        if (!reportedError) queue(failureEvents(entry.agent, error ?? { message }));
        else if (!hasLimit && quotaError('', message)) queue([limitEvent(entry.agent, { status: 'blocked' })]);
      }
    }
    finishTurn(false);
  }

  entry.active = {
    onLine(line) {
      if (finished) return;
      try {
        queue(parseLine(line, state));
      } catch {
        if (!reportedError) {
          reportedError = true;
          pending.push({ type: 'error', code: 'EPROTO', message: 'Keluaran agen tidak dapat diproses.' });
          wake?.();
        }
      }
    },
    onExit(code, exitSignal, error) {
      complete(code, exitSignal, error);
    },
  };

  const write = text => Promise.resolve().then(() => entry.handle.write(text));
  void write(input.initial).catch(error => complete(null, null, error));
  if (entry.agent === 'claude') {
    bindClaudeControl(state, opts, write, () => finished || entry.closed, error => complete(null, null, error));
  }
  opts.onInput?.((text, id) => {
    if (finished || entry.closed || opts.signal?.aborted || typeof text !== 'string' || !text.trim()) return false;
    state.pendingInput.push({ id, text });
    void write(input.encode(text)).catch(() => finishTurn(false));
    return true;
  });

  return {
    async *[Symbol.asyncIterator]() {
      try {
        while (!finished || pending.length) {
          if (!pending.length) await new Promise(resolve => { wake = resolve; });
          wake = undefined;
          for (const event of pending.splice(0)) yield event;
        }
      } finally {
        if (!finished) {
          stopper.stop();
          finishTurn(false);
        }
        foregroundConsumed = true;
        for (const event of late.splice(0)) opts.onBackgroundStep?.(event);
      }
    },
  };
}
