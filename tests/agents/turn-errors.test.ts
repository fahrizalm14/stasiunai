import { expect, test } from 'bun:test';
import * as claude from '../../src/core/agents/claude.js';
import * as codex from '../../src/core/agents/codex.js';
import * as agy from '../../src/core/agents/agy.js';
import { failureEvents, processFailureEvents } from '../../src/core/agents/common.js';
import {
  CLI_AUTH_CODE,
  CLI_BROKEN_CODE,
  CLI_MISSING_CODE,
  CWD_MISSING_CODE,
  EMPTY_RESULT_CODE,
  isCliAuthError,
  isCliBrokenError,
  loginCommandFor,
  sanitizeErrorMessage,
} from '../../src/core/agents/turn-errors.js';
import { hasTurnConnectionFailure } from '../../src/core/turn-network.js';
import { applyTurnOutcome, restoreTurnOutcome } from '../../src/ui/turn-outcome.js';
import { createChatTurns } from '../../src/ui/turns.js';
import { createStore } from '../../src/ui/state.js';
import type { ChatMessage } from '../../src/ui/state.js';
import type { AgentEvent, AgentId } from '../../src/core/types.js';
import type { AgentOptions } from '../../src/core/agents/common.js';
import type { ProcessHandle } from '../../src/platform/contract.js';
import { mockPlatform, mockProcessHandle } from '../platform/mock.js';

const adapters = [
  ['claude', claude],
  ['codex', codex],
  ['agy', agy],
] as const;

function collectEvents(stream: AsyncIterable<AgentEvent>): Promise<AgentEvent[]> {
  return (async () => {
    const events: AgentEvent[] = [];
    for await (const event of stream) events.push(event);
    return events;
  })();
}

function scriptedProcess(opts: {
  stdout?: string[];
  stderr?: string[];
  code?: number | null;
  signal?: string | null;
  error?: unknown;
}): ProcessHandle {
  const outListeners: Record<'stdout' | 'stderr', Array<(chunk: string) => void>> = {
    stdout: [],
    stderr: [],
  };
  let exitListener: ((code: number | null, signal: string | null) => void) | null = null;
  let errorListener: ((error: Error) => void) | null = null;
  let fired = false;
  const trigger = () => {
    if (fired) return;
    fired = true;
    queueMicrotask(() => {
      for (const chunk of opts.stderr ?? []) outListeners.stderr.forEach(fn => fn(chunk));
      for (const chunk of opts.stdout ?? []) outListeners.stdout.forEach(fn => fn(chunk));
      if (opts.error !== undefined) errorListener?.(opts.error as Error);
      else exitListener?.(opts.code ?? 0, opts.signal ?? null);
    });
  };
  return mockProcessHandle({
    onOutput(channel, fn) {
      outListeners[channel].push(fn);
    },
    onExit(fn) {
      exitListener = fn;
      trigger();
    },
    onError(fn) {
      errorListener = fn;
      trigger();
    },
  });
}

function platformFor(handle: ProcessHandle, exists = true) {
  return mockPlatform({
    fs: { home: async () => '/home/test', exists: async () => exists },
    proc: {
      spawn: () => handle,
    },
  });
}

function interactivePlatformFor(handle: ProcessHandle, exists = true) {
  return mockPlatform({
    kind: 'desktop',
    fs: { home: async () => '/home/test', exists: async () => exists },
    proc: {
      spawn: () => handle,
    },
  });
}

for (const [agent, adapter] of adapters) {
  test(`${agent}: not logged in (stderr, exit 1) is classified as ECLIAUTH`, async () => {
    const stderr = agent === 'claude'
      ? 'Not logged in · Please run /login\n'
      : agent === 'codex'
        ? 'Error: Not logged in. Run `codex login` to authenticate.\n'
        : 'Authentication required. Please run `agy login` first.\n';
    const handle = scriptedProcess({ stderr: [stderr], code: 1 });
    const events = await collectEvents(adapter.run(platformFor(handle), {
      cwd: '/tmp/proj', prompt: 'hi', permission: 'edit',
    }));
    const err = events.find(e => e.type === 'error');
    expect(err?.type === 'error' ? err.code : undefined).toBe(CLI_AUTH_CODE);
    expect(events.at(-1)).toEqual({ type: 'done', status: 'error' });
  });

  test(`${agent}: non-executable CLI (EACCES posix_spawn) is classified as ECLIBROKEN`, async () => {
    const err = Object.assign(new Error('posix_spawn failed: EACCES permission denied'), { code: 'EACCES' });
    const handle = scriptedProcess({ error: err });
    const events = await collectEvents(adapter.run(platformFor(handle), {
      cwd: '/tmp/proj', prompt: 'hi', permission: 'edit',
    }));
    const errorEvent = events.find(e => e.type === 'error');
    expect(errorEvent?.type === 'error' ? errorEvent.code : undefined).toBe(CLI_BROKEN_CODE);
    expect(events.at(-1)).toEqual({ type: 'done', status: 'error' });
  });

  test(`${agent}: missing working folder fails before spawn with ECWDMISSING`, async () => {
    let spawned = false;
    const platform = mockPlatform({
      kind: 'desktop',
      fs: { exists: async () => false },
      proc: {
        spawn: () => {
          spawned = true;
          return mockProcessHandle();
        },
      },
    });
    const events = await collectEvents(adapter.run(platform, {
      cwd: '/tmp/does-not-exist-218', prompt: 'hi', permission: 'edit',
    }));
    expect(spawned).toBe(false);
    const errorEvent = events.find(e => e.type === 'error');
    expect(errorEvent?.type === 'error' ? errorEvent.code : undefined).toBe(CWD_MISSING_CODE);
    expect(errorEvent?.type === 'error' ? errorEvent.message : '').toContain('/tmp/does-not-exist-218');
  });

  test(`${agent}: exit 0 without output fails with EEMPTY`, async () => {
    const handle = scriptedProcess({ stdout: [], stderr: [], code: 0 });
    const events = await collectEvents(adapter.run(platformFor(handle), {
      cwd: '/tmp/proj', prompt: 'hi', permission: 'edit',
    }));
    const errorEvent = events.find(e => e.type === 'error');
    expect(errorEvent?.type === 'error' ? errorEvent.code : undefined).toBe(EMPTY_RESULT_CODE);
    expect(events.at(-1)).toEqual({ type: 'done', status: 'error' });
  });

  test(`${agent}: non-JSON output with exit 0 fails with EEMPTY`, async () => {
    const handle = scriptedProcess({ stdout: ['not json at all\n'], stderr: [], code: 0 });
    const events = await collectEvents(adapter.run(platformFor(handle), {
      cwd: '/tmp/proj', prompt: 'hi', permission: 'edit',
    }));
    const errorEvent = events.find(e => e.type === 'error');
    expect(errorEvent?.type === 'error' ? errorEvent.code : undefined).toBe(EMPTY_RESULT_CODE);
    expect(events.at(-1)).toEqual({ type: 'done', status: 'error' });
  });
}

// Interactive paths for Codex and Antigravity (auto / ask)
for (const [agent, adapter] of [['codex', codex], ['agy', agy]] as const) {
  test(`${agent} interactive: stderr on exit 1 is preserved instead of EPROTO`, async () => {
    const stderr = agent === 'codex'
      ? 'Error: Not logged in. Please run codex login.\n'
      : 'Please login before using agy.\n';
    const handle = scriptedProcess({ stderr: [stderr], code: 1 });
    const events = await collectEvents(adapter.run(interactivePlatformFor(handle), {
      cwd: '/tmp/proj', prompt: 'hi', permission: 'ask', onApproval() {},
    }));
    const errorEvent = events.find(e => e.type === 'error');
    expect(errorEvent?.type === 'error' ? errorEvent.code : undefined).toBe(CLI_AUTH_CODE);
    expect(errorEvent?.type === 'error' ? errorEvent.message : '').not.toBe('CLI berhenti sebelum giliran selesai.');
  });

  test(`${agent} interactive: EACCES spawn error is classified as ECLIBROKEN`, async () => {
    const handle = scriptedProcess({ error: Object.assign(new Error('posix_spawn EACCES'), { code: 'EACCES' }) });
    const events = await collectEvents(adapter.run(interactivePlatformFor(handle), {
      cwd: '/tmp/proj', prompt: 'hi', permission: 'ask', onApproval() {},
    }));
    const errorEvent = events.find(e => e.type === 'error');
    expect(errorEvent?.type === 'error' ? errorEvent.code : undefined).toBe(CLI_BROKEN_CODE);
  });

  test(`${agent} interactive: exit 0 without result fails with EEMPTY`, async () => {
    const handle = scriptedProcess({ stdout: [], stderr: [], code: 0 });
    const events = await collectEvents(adapter.run(interactivePlatformFor(handle), {
      cwd: '/tmp/proj', prompt: 'hi', permission: 'ask', onApproval() {},
    }));
    const errorEvent = events.find(e => e.type === 'error');
    expect(errorEvent?.type === 'error' ? errorEvent.code : undefined).toBe(EMPTY_RESULT_CODE);
  });
}

test('claude: tool-only turn with result event stays success', async () => {
  const stdout = [
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'ls' } }] } }) + '\n',
    JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] } }) + '\n',
    JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: '' }) + '\n',
  ];
  const handle = scriptedProcess({ stdout, code: 0 });
  const events = await collectEvents(claude.run(platformFor(handle), {
    cwd: '/tmp/proj', prompt: 'run ls', permission: 'edit',
  }));
  expect(events.filter(e => e.type === 'error')).toHaveLength(0);
  expect(events.at(-1)).toEqual({ type: 'done', status: 'success' });
});

test('codex: internal log filtering still applies on failure stderr', async () => {
  const stderr = [
    '2026-01-01T00:00:00Z INFO codex_core::session: starting session\n',
    'ERROR codex_core::auth: internal trace line\n',
    'Error: Not logged in\n',
  ];
  const handle = scriptedProcess({ stderr, code: 1 });
  const events = await collectEvents(codex.run(platformFor(handle), {
    cwd: '/tmp/proj', prompt: 'hi', permission: 'edit',
  }));
  const errorEvent = events.find(e => e.type === 'error');
  expect(errorEvent?.type === 'error' ? errorEvent.message : '').toContain('Not logged in');
  expect(errorEvent?.type === 'error' ? errorEvent.message : '').not.toContain('starting session');
});

test('tool and MCP HTTP 401 errors are not misclassified as ECLIAUTH', () => {
  expect(isCliAuthError('claude', undefined, 'MCP server github returned HTTP 401 Unauthorized')).toBe(false);
  expect(isCliAuthError('codex', undefined, 'curl: 401 Unauthorized from https://api.example.com')).toBe(false);
  expect(isCliAuthError('agy', undefined, 'Tool fetch returned status 401')).toBe(false);
  expect(isCliAuthError('claude', undefined, 'Not logged in · Please run /login')).toBe(true);
  expect(isCliAuthError('codex', undefined, 'Error: Not logged in')).toBe(true);
  expect(isCliAuthError('agy', undefined, 'Please login with agy login')).toBe(true);
  expect(loginCommandFor('claude')).toBe('claude auth login');
  expect(loginCommandFor('codex')).toBe('codex login');
  expect(loginCommandFor('agy')).toBe('agy login');
});

test('error helpers classify broken CLI and redact tokens', () => {
  expect(isCliBrokenError('EACCES', '')).toBe(true);
  expect(isCliBrokenError('ENOEXEC', '')).toBe(true);
  expect(isCliBrokenError(undefined, 'posix_spawn failed: permission denied')).toBe(true);
  expect(processFailureEvents('claude', Object.assign(new Error('posix_spawn failed'), { code: 'EACCES' }))[0])
    .toMatchObject({ type: 'error', code: CLI_BROKEN_CODE });
  const [authEvent] = failureEvents('claude', { message: 'Not logged in Bearer sk-1234567890abcdefghij' });
  expect(authEvent?.type === 'error' ? authEvent.code : undefined).toBe(CLI_AUTH_CODE);
  const redacted = sanitizeErrorMessage('Authorization: Bearer secret_token_1234567890 sk-1234567890abcdefghij');
  expect(redacted).not.toContain('secret_token_1234567890');
  expect(redacted).not.toContain('sk-1234567890abcdefghij');
});

test('network disconnect detection covers ECONNRESET, ETIMEDOUT, and friends', () => {
  for (const error of [
    { code: 'ECONNRESET', message: 'read ECONNRESET' },
    { code: 'ETIMEDOUT', message: 'request timed out' },
    { code: 'ECONNREFUSED', message: 'connect ECONNREFUSED' },
    { message: 'socket hang up' },
    { message: 'TypeError: fetch failed' },
    { message: 'stream disconnected: connection reset by peer' },
  ]) {
    expect(hasTurnConnectionFailure({ error })).toBe(true);
  }
  expect(hasTurnConnectionFailure({ error: { code: CLI_AUTH_CODE, message: 'Not logged in' } })).toBe(false);
});

test('turnError persists and restores across reload without DB migration', () => {
  for (const code of [CLI_MISSING_CODE, CLI_AUTH_CODE, CLI_BROKEN_CODE, CWD_MISSING_CODE, EMPTY_RESULT_CODE]) {
    const message = {
      id: 'm1', role: 'assistant' as const, status: 'error' as const, createdAt: 0,
      error: { code, message: `Detail for ${code}` },
    };
    const meta = applyTurnOutcome(message, { agent: 'claude', prompt: 'test', cwd: '/tmp/proj', permission: 'edit' });
    expect(meta?.turnError).toEqual({ code, message: `Detail for ${code}` });
    const restored = restoreTurnOutcome<Partial<ChatMessage>>({ id: 'm1', role: 'assistant', status: 'error' }, meta);
    expect(restored.error).toEqual({ code, message: `Detail for ${code}` });
  }
});

test('idle watchdog shows stalled without stopping, and respects approvals and running steps', async () => {
  const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
  const createControlledStream = () => {
    const queue: AgentEvent[] = [];
    let wake: (() => void) | null = null;
    let done = false;
    return {
      push(event: AgentEvent) {
        queue.push(event);
        wake?.();
        wake = null;
      },
      finish() {
        done = true;
        wake?.();
        wake = null;
      },
      async *[Symbol.asyncIterator]() {
        while (!done || queue.length) {
          if (!queue.length) await new Promise<void>(resolve => { wake = resolve; });
          for (const event of queue.splice(0)) yield event;
        }
      },
    };
  };

  const setupStore = () => {
    const store = createStore();
    const conv = store.getActiveConversation();
    conv.loaded = true;
    store.state.platformMode = 'desktop';
    store.state.storageReady = true;
    store.state.accessState = 'granted';
    store.state.modelsByAgent[conv.activeAgent] = [{ id: 'test-model', label: 'Test', efforts: [] }];
    conv.activeModel = 'test-model';
    return { store, conv };
  };

  // 1. Triggers stalled after idleTimeoutMs without aborting
  {
    const { store, conv } = setupStore();
    const stream = createControlledStream();
    let aborted = false;
    const turns = createChatTurns({
      store,
      getPlatform: () => mockPlatform(),
      idleTimeoutMs: 25,
      scheduleFrame: fn => fn(),
      startTurn: (_p, _a, opts: AgentOptions) => {
        opts.signal?.addEventListener('abort', () => { aborted = true; });
        return stream;
      },
    });
    expect(turns.send('hello', 'hello', [], conv)).toBe(true);
    await sleep(60);
    const msg = conv.messages.find(m => m.role === 'assistant');
    expect(msg?.stalled).toBe(true);
    expect(aborted).toBe(false);
    turns.keepWaiting(conv);
    expect(msg?.stalled).toBe(false);
    stream.push({ type: 'done', status: 'success' });
    stream.finish();
    await sleep(20);
  }

  // 2. Does NOT trigger stalled while waiting for user approval
  {
    const { store, conv } = setupStore();
    const stream = createControlledStream();
    const turns = createChatTurns({
      store,
      getPlatform: () => mockPlatform(),
      idleTimeoutMs: 25,
      scheduleFrame: fn => fn(),
      startTurn: () => stream,
    });
    expect(turns.send('approve me', 'approve me', [], conv)).toBe(true);
    stream.push({ type: 'approval', id: 'req-1', tool: 'Bash', write: true });
    await sleep(60);
    const msg = conv.messages.find(m => m.role === 'assistant');
    expect(msg?.stalled).toBeFalsy();
    stream.push({ type: 'done', status: 'success' });
    stream.finish();
    await sleep(20);
  }

  // 3. Does NOT trigger stalled while a step is running
  {
    const { store, conv } = setupStore();
    const stream = createControlledStream();
    const turns = createChatTurns({
      store,
      getPlatform: () => mockPlatform(),
      idleTimeoutMs: 25,
      scheduleFrame: fn => fn(),
      startTurn: () => stream,
    });
    expect(turns.send('long cmd', 'long cmd', [], conv)).toBe(true);
    stream.push({ type: 'step', kind: 'command', title: 'Run build', detail: '', key: 'cmd-1', state: 'running' });
    await sleep(60);
    const msg = conv.messages.find(m => m.role === 'assistant');
    expect(msg?.stalled).toBeFalsy();
    stream.push({ type: 'done', status: 'success' });
    stream.finish();
    await sleep(20);
  }
});
