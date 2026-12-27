import { expect, test } from 'bun:test';
import { startBridge } from '../../dev/bridge.js';
import type { AgentEvent } from '../../src/core/agents/common.js';
import { attach as attachClaude, parseLine as parseClaude } from '../../src/core/agents/claude.js';
import { parseLine as parseCodex } from '../../src/core/agents/codex.js';
import { attachAgent, runAgent } from '../../src/core/agents/common.js';
import { createBridgePlatform } from '../../src/platform/bridge.js';
import { createNodePlatform } from '../../src/platform/node.js';
import { createRelaySessions, PEER, serveRelaySessions, type Relay } from '../../src/platform/relay-sessions.js';
import { createSessionHost } from '../../src/platform/session-host.js';
import type { SessionHandle } from '../../src/platform/sessions.js';
import type { SessionSyncEvent } from '../../src/platform/session-sync.js';
import { mockPlatform, mockProcessHandle, must } from '../platform/mock.js';
import { memoryTransport } from './bridge-transport.js';

type BridgeSessions = Awaited<ReturnType<typeof startBridge>>['sessions'];

const waitFor = async (check: () => unknown, label: string) => {
  for (let i = 0; i < 300; i += 1) {
    if (check()) return;
    await Bun.sleep(10);
  }
  throw new Error(`timeout: ${label}`);
};

function collectHandle(handle: SessionHandle) {
  const state = {
    stdout: '',
    seqs: [] as number[],
    stopped: false,
    exit: null as { code: number | null; signal: string | null } | null,
    error: null as (Error & { code?: string }) | null,
  };
  handle.onOutput('stdout', (chunk, seq) => { state.stdout += chunk; state.seqs.push(seq); });
  handle.onStopped?.(() => { state.stopped = true; });
  handle.onExit((code, signal) => { state.exit = { code, signal }; });
  handle.onError(error => { state.error = error; });
  return state;
}

function collectAgentEvents(stream: AsyncIterable<AgentEvent>) {
  const events: AgentEvent[] = [];
  const done = (async () => {
    for await (const event of stream) events.push(event);
  })();
  return { events, done };
}

function sharedRelay() {
  const hostListeners = new Set<(messages: string[]) => void>();
  const uiListeners = new Set<(messages: string[]) => void>();
  const deliver = (targets: Set<(messages: string[]) => void>, messages: string[]) => {
    const snapshot = [...targets];
    setTimeout(() => { for (const fn of snapshot) if (targets.has(fn)) fn(messages); }, 1);
  };
  return {
    host(): Relay {
      return {
        async listen(onMessages) {
          hostListeners.add(onMessages);
          if (uiListeners.size) deliver(hostListeners, [PEER]);
        },
        async send(messages) {
          if (!uiListeners.size) throw new Error('not connected');
          deliver(uiListeners, messages);
        },
      };
    },
    client(): Relay {
      return {
        async listen(onMessages) {
          uiListeners.add(onMessages);
          if (hostListeners.size) setTimeout(() => onMessages([PEER]), 1);
        },
        async send(messages) {
          if (!hostListeners.size) throw new Error('not connected');
          deliver(hostListeners, messages);
        },
      };
    },
  };
}

async function withDualBridge(
  run: (ctx: {
    connect: () => ReturnType<typeof createBridgePlatform>;
    sessions: BridgeSessions;
    sockets: Array<{ close: () => void }>;
  }) => Promise<void>,
  extra: { persistence?: Parameters<typeof createSessionHost>[0]['persistence'] } = {},
) {
  const transport = memoryTransport();
  const sockets: Array<{ close: () => void }> = [];
  class Socket extends transport.WebSocket {
    constructor(endpoint: string | URL) {
      super(endpoint);
      sockets.push(this);
    }
  }
  const { server, url, sessions } = await startBridge({
    serve: options => transport.serve(options),
    ...(extra.persistence ? { persistence: extra.persistence } : {}),
  });
  const connect = () => createBridgePlatform({ url, WebSocket: Socket as unknown as typeof WebSocket });
  try {
    await run({ connect, sessions, sockets });
  } finally {
    sessions.dispose();
    await server.stop(true);
  }
}

test('two relay clients follow one running turn simultaneously without disconnecting each other', async () => {
  const relay = sharedRelay();
  const host = createSessionHost({ platform: createNodePlatform() });
  try {
    await serveRelaySessions(relay.host(), host);
    const clientA = createRelaySessions(relay.client()).sessions;
    const clientB = createRelaySessions(relay.client()).sessions;
    const script = ['-c', 'echo start; while read line; do echo "reply $line"; done; echo finish'];
    const a = collectHandle(clientA.start('relay-dual-1', '/bin/sh', script));
    await waitFor(() => a.stdout === 'start\n', 'client A start');

    const b = collectHandle(clientB.attach('relay-dual-1', 0));
    await waitFor(() => b.stdout === 'start\n', 'client B replay');

    await clientB.attach('relay-dual-1', 0).attached;
    const aHandle = clientA.attach('relay-dual-1', 0);
    const aReplay = collectHandle(aHandle);
    await waitFor(() => aReplay.stdout === 'start\n', 'client A still connected');

    await aHandle.write('ping\n');
    await waitFor(() => a.stdout.includes('reply ping') && b.stdout.includes('reply ping') && aReplay.stdout.includes('reply ping'), 'both receive live output');

    await aHandle.end();
    await waitFor(() => a.exit !== null && b.exit !== null && aReplay.exit !== null, 'all exit');
    expect(a.error).toBeNull();
    expect(b.error).toBeNull();
    expect(a.stdout).toBe('start\nreply ping\nfinish\n');
    expect(b.stdout).toBe('start\nreply ping\nfinish\n');
    expect(a.exit).toEqual({ code: 0, signal: null });
    expect(b.exit).toEqual({ code: 0, signal: null });
  } finally {
    host.dispose();
  }
});

test('Stop from one client ends the turn as stopped on both clients and in late replay', async () => {
  const script = `
    console.log(JSON.stringify({ type: 'thread.started', thread_id: 'codex-stop' }));
    console.log(JSON.stringify({ type: 'item.completed', item: { id: 'm1', type: 'agent_message', text: 'mulai ' } }));
    process.on('SIGINT', () => { process.exit(130); });
    setInterval(() => {}, 1000);
  `;
  await withDualBridge(async ({ connect }) => {
    const clientA = connect();
    const clientB = connect();
    const controllerA = new AbortController();
    const controllerB = new AbortController();

    const streamA = collectAgentEvents(runAgent(
      clientA,
      { prompt: 'kerja', cwd: '/tmp', sessionKey: 'stop-dual', signal: controllerA.signal },
      'codex',
      async () => [process.execPath, ['-e', script]],
      parseCodex,
      undefined,
    ));
    await waitFor(() => streamA.events.some(event => event.type === 'text'), 'client A partial text');

    const streamB = collectAgentEvents(attachAgent(
      clientB,
      { prompt: '', cwd: '/tmp', sessionKey: 'stop-dual', signal: controllerB.signal },
      'codex',
      parseCodex,
    ));
    await waitFor(() => streamB.events.some(event => event.type === 'text'), 'client B partial text');

    // Only client A triggers Stop; client B's local AbortController is NOT aborted.
    controllerA.abort();
    await Promise.all([streamA.done, streamB.done]);

    expect(streamA.events.at(-1)).toEqual({ type: 'done', status: 'stopped' });
    expect(streamB.events.at(-1)).toEqual({ type: 'done', status: 'stopped' });
    expect(streamB.events.some(event => event.type === 'error')).toBe(false);
    expect(await clientB.sessions.status('stop-dual')).toMatchObject({ state: 'exited', stopped: true });

    const late = collectAgentEvents(attachAgent(
      clientB,
      { prompt: '', cwd: '/tmp', sessionKey: 'stop-dual' },
      'codex',
      parseCodex,
    ));
    await late.done;
    expect(late.events.at(-1)).toEqual({ type: 'done', status: 'stopped' });
  });
});

test('two clients following one Claude turn share steps, checklist, single approval answer, and final answer', async () => {
  const script = `
    console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'claude-1' }));
    console.log(JSON.stringify({ type: 'assistant', message: { content: [
      { type: 'tool_use', id: 'tu-plan', name: 'TodoWrite', input: { todos: [
        { content: 'Baca kode', status: 'completed' },
        { content: 'Tulis tes', status: 'in_progress' },
      ] } },
      { type: 'tool_use', id: 'tu-bash', name: 'Bash', input: { command: 'ls' } },
    ] } }));
    console.log(JSON.stringify({ type: 'control_request', request_id: 'req-1', request: {
      subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'ls' } } }));
    for await (const line of console) {
      if (!line.trim()) continue;
      const { response } = JSON.parse(line);
      if (response?.request_id !== 'req-1') process.exit(2);
      if (response.response.behavior !== 'allow') process.exit(3);
      console.log(JSON.stringify({ type: 'user', message: { content: [
        { type: 'tool_result', tool_use_id: 'tu-bash', content: 'ok' },
      ] } }));
      console.log(JSON.stringify({ type: 'assistant', message: { content: [
        { type: 'tool_use', id: 'tu-plan-2', name: 'TodoWrite', input: { todos: [
          { content: 'Baca kode', status: 'completed' },
          { content: 'Tulis tes', status: 'completed' },
        ] } },
        { type: 'text', text: 'Jawaban akhir Claude.' },
      ] } }));
      console.log(JSON.stringify({ type: 'result', subtype: 'success', result: 'Jawaban akhir Claude.', session_id: 'claude-1' }));
    }
  `;
  await withDualBridge(async ({ connect, sessions }) => {
    const clientA = connect();
    const clientB = connect();
    const respondA: { fn: ((id: string, allow: boolean, message?: string) => boolean) | null } = { fn: null };
    const respondB: { fn: ((id: string, allow: boolean, message?: string) => boolean) | null } = { fn: null };
    const syncA: SessionSyncEvent[] = [];
    const syncB: SessionSyncEvent[] = [];
    const unsubA = clientA.sessions.subscribe?.(event => syncA.push(event));
    const unsubB = clientB.sessions.subscribe?.(event => syncB.push(event));

    try {
      const streamA = collectAgentEvents(runAgent(
        clientA,
        {
          prompt: 'cek folder', cwd: '/tmp', sessionKey: 'claude-dual', permission: 'ask',
          onApproval: fn => { respondA.fn = fn; },
        },
        'claude',
        async () => [process.execPath, ['-e', script]],
        parseClaude,
        { initial: '', encode: text => text },
      ));
      await waitFor(() => streamA.events.some(event => event.type === 'approval'), 'client A approval');

      const streamB = collectAgentEvents(attachClaude(clientB, {
        prompt: '', cwd: '/tmp', sessionKey: 'claude-dual', permission: 'ask',
        onApproval: fn => { respondB.fn = fn; },
      }));
      await waitFor(() => streamB.events.some(event => event.type === 'approval'), 'client B approval');

      // Client B answers the approval; client A must receive approval-resolved and cannot answer again.
      const answerA = must(respondA.fn, 'responder A');
      const answerB = must(respondB.fn, 'responder B');
      expect(answerB('req-1', true)).toBe(true);
      expect(answerB('req-1', true)).toBe(false);

      await Promise.all([streamA.done, streamB.done]);

      expect(streamA.events.some(event => event.type === 'approval-resolved' && event.id === 'req-1')).toBe(true);
      expect(answerA('req-1', false)).toBe(false);
      expect(respondA.fn).toBeNull();

      const textOf = (events: AgentEvent[]) => events.filter(event => event.type === 'text').map(event => event.delta).join('');
      const planOf = (events: AgentEvent[]) => events.filter(event => event.type === 'step' && event.kind === 'plan').at(-1);
      expect(textOf(streamA.events)).toBe('Jawaban akhir Claude.');
      expect(textOf(streamB.events)).toBe('Jawaban akhir Claude.');
      expect(planOf(streamA.events)).toEqual(planOf(streamB.events));
      expect(streamA.events.at(-1)).toEqual({ type: 'done', status: 'success' });
      expect(streamB.events.at(-1)).toEqual({ type: 'done', status: 'success' });
      expect(sessions.list()).toHaveLength(1);

      await waitFor(() => syncA.some(event => event.type === 'approval-resolved')
        && syncB.some(event => event.type === 'approval-resolved'), 'sync broadcasts');
      expect(syncA.map(event => event.type)).toContain('started');
      expect(syncB.map(event => event.type)).toContain('approval');
      expect(syncB.map(event => event.type)).toContain('exit');
    } finally {
      unsubA?.();
      unsubB?.();
    }
  });
});

test('two clients following one Codex or Antigravity interactive turn resolve approval once and keep matching history', async () => {
  for (const agent of ['codex', 'agy'] as const) {
    const eventsOut: Partial<Record<string, (chunk: string) => void>> = {};
    const exitBox: { fn: ((code: number | null, signal: string | null) => void) | null } = { fn: null };
    const answers: Array<{ id: string; allow: boolean }> = [];
    const fake = mockPlatform({
      proc: {
        spawn: () => mockProcessHandle({
          pid: Promise.resolve(42),
          onOutput: (channel, listener) => { eventsOut[channel] = listener; },
          onExit: listener => { exitBox.fn = listener; },
          write: async data => {
            const parsed = JSON.parse(data);
            answers.push(parsed);
            if (parsed.id === 'ap-1' && answers.length === 1) {
              must(eventsOut.stdout, 'stdout')(JSON.stringify({ type: 'approval-resolved', id: 'ap-1' }) + '\n');
              must(eventsOut.stdout, 'stdout')(JSON.stringify({ type: 'step', kind: 'plan', title: 'Rencana', detail: '2 langkah', state: 'done', info: { op: 'todo', todos: [{ taskId: '1', text: 'Satu', status: 'completed' }] } }) + '\n');
              must(eventsOut.stdout, 'stdout')(JSON.stringify({ type: 'text', delta: `Selesai ${agent}.` }) + '\n');
              must(eventsOut.stdout, 'stdout')(JSON.stringify({ type: 'done', status: 'success' }) + '\n');
              must(exitBox.fn, 'exit')(0, null);
            }
          },
        }),
      },
    });
    const host = createSessionHost({ platform: fake });
    try {
      const turnId = `interactive-${agent}`;
      host.start(turnId, '/bin/mock', [], {
        meta: { conversationId: `conv-${agent}`, assistantMessageId: `ast-${agent}`, agent },
      });
      const emitLine = (event: Record<string, unknown>) =>
        must(eventsOut.stdout, 'stdout')(JSON.stringify(event) + '\n');
      emitLine({ type: 'session', sessionId: `sid-${agent}` });
      emitLine({ type: 'step', kind: 'command', title: 'Uji', detail: 'echo ok', state: 'running', key: 'cmd-1' });
      emitLine({ type: 'approval', id: 'ap-1', tool: 'Bash', detail: 'echo ok' });

      const aLines: string[] = [];
      const bLines: string[] = [];
      host.attach(turnId, 0, (event, args) => { if (event === 'stdout') aLines.push(String(args[0])); });
      host.attach(turnId, 0, (event, args) => { if (event === 'stdout') bLines.push(String(args[0])); });

      await host.write(turnId, JSON.stringify({ id: 'ap-1', allow: true }));
      expect(aLines).toEqual(bLines);
      expect(aLines.some(line => line.includes('approval-resolved'))).toBe(true);
      expect(aLines.some(line => line.includes(`Selesai ${agent}.`))).toBe(true);
      expect(answers).toEqual([{ id: 'ap-1', allow: true }]);
    } finally {
      host.dispose();
    }
  }
});

test('host-owned persistence writes SQLite events exactly once across two followers and clients keep independent chats', async () => {
  const persisted: Array<{ kind: string; id: string; detail?: unknown }> = [];
  const persistence = {
    onStart: (id: string, meta: { conversationId?: string } | null) => {
      persisted.push({ kind: 'start', id, detail: meta?.conversationId });
    },
    onEvent: (id: string, event: { seq: number; channel: string; data: string }) => {
      persisted.push({ kind: `event:${event.channel}`, id, detail: event.seq });
    },
    onStopped: (id: string) => {
      persisted.push({ kind: 'stopped', id });
    },
    onExit: (id: string, code: number | null, signal: string | null, stopped: boolean) => {
      persisted.push({ kind: 'exit', id, detail: { code, signal, stopped } });
    },
  };
  await withDualBridge(async ({ connect, sessions }) => {
    const clientA = connect();
    const clientB = connect();
    const script = `
      console.log('step-1');
      process.stdin.resume();
      process.stdin.on('end', () => console.log('final'));
    `;
    const handleA = clientA.sessions.start('chat-1-turn', process.execPath, ['-e', script], {
      meta: { conversationId: 'chat-1', assistantMessageId: 'ast-1', agent: 'codex' },
    });
    const handleBChat2 = clientB.sessions.start('chat-2-turn', process.execPath, ['-e', script], {
      meta: { conversationId: 'chat-2', assistantMessageId: 'ast-2', agent: 'claude' },
    });
    const outA = collectHandle(handleA);
    const outB2 = collectHandle(handleBChat2);
    await waitFor(() => outA.stdout === 'step-1\n' && outB2.stdout === 'step-1\n', 'both chats started');

    // Second client attaches to chat-1 without affecting its own chat-2 turn.
    const followChat1 = clientB.sessions.attach('chat-1-turn', 0);
    const followState = collectHandle(followChat1);
    const attachInfo = await followChat1.attached;
    expect(attachInfo).toMatchObject({ hostPersisted: true, meta: { conversationId: 'chat-1', assistantMessageId: 'ast-1' } });
    await waitFor(() => followState.stdout === 'step-1\n', 'client B sees chat-1');

    // Stop chat-1 from client B: chat-2 keeps running untouched.
    await clientB.sessions.kill('chat-1-turn', 'SIGKILL');
    await waitFor(() => outA.exit !== null && followState.exit !== null, 'chat-1 stopped');
    expect(outA.stopped).toBe(true);
    expect(followState.stopped).toBe(true);
    expect(sessions.status('chat-2-turn').state).toBe('running');
    expect(outB2.exit).toBeNull();

    await handleBChat2.end();
    await waitFor(() => outB2.exit !== null, 'chat-2 finished');

    const chat1Events = persisted.filter(row => row.id === 'chat-1-turn');
    expect(chat1Events.filter(row => row.kind === 'start')).toEqual([{ kind: 'start', id: 'chat-1-turn', detail: 'chat-1' }]);
    expect(chat1Events.filter(row => row.kind === 'event:stdout').map(row => row.detail)).toEqual([0]);
    expect(chat1Events.filter(row => row.kind === 'stopped')).toHaveLength(1);
    expect(chat1Events.filter(row => row.kind === 'exit')).toEqual([
      { kind: 'exit', id: 'chat-1-turn', detail: { code: null, signal: 'SIGKILL', stopped: true } },
    ]);
  }, { persistence });
});
