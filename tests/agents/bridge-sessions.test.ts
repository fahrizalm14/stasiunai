import { expect, test } from 'bun:test';
import { startBridge } from '../../dev/bridge.js';
import type { AgentEvent } from '../../src/core/agents/common.js';
import type { KillSignal, OutputChannel } from '../../src/platform/contract.js';
import { createBridgePlatform } from '../../src/platform/bridge.js';
import type { HostPlatform, SessionHandle } from '../../src/platform/sessions.js';
import { mockPlatform, mockProcessHandle, must } from '../platform/mock.js';
import { memoryTransport } from './bridge-transport.js';

type BridgeSessions = Awaited<ReturnType<typeof startBridge>>['sessions'];

const holdScript = `
  console.log('one');
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', () => {});
  process.stdin.on('end', () => { console.log('two'); });
`;
const waitFor = async (check: () => unknown, label: string) => {
  for (let i = 0; i < 200; i += 1) {
    if (check()) return;
    await new Promise(done => setTimeout(done, 10));
  }
  throw new Error(`timeout: ${label}`);
};

async function withBridge(run: (ctx: {
  connect: () => HostPlatform & Required<Pick<HostPlatform, 'sessions'>>;
  sessions: BridgeSessions;
  sockets: Array<{ close: () => void }>;
}) => Promise<void>) {
  const transport = memoryTransport();
  const sockets: Array<{ close: () => void }> = [];
  class Socket extends transport.WebSocket {
    constructor(endpoint: string | URL) {
      super(endpoint);
      sockets.push(this);
    }
  }
  const { server, url, sessions } = await startBridge({ serve: options => transport.serve(options) });
  const connect = () => createBridgePlatform({ url, WebSocket: Socket as unknown as typeof WebSocket });
  try {
    await run({ connect, sessions, sockets });
  } finally {
    sessions.dispose();
    await server.stop(true);
  }
}

interface CollectedOutput {
  stdout: string;
  seqs: number[];
  exit: { code: number | null; signal: string | null } | null;
  error: (Error & { code?: string }) | null;
}

function collect(handle: SessionHandle): CollectedOutput {
  const state: CollectedOutput = { stdout: '', seqs: [], exit: null, error: null };
  handle.onOutput('stdout', (chunk, seq) => { state.stdout += chunk; state.seqs.push(seq); });
  handle.onExit((code, signal) => { state.exit = { code, signal }; });
  handle.onError(error => { state.error = error; });
  return state;
}

test('a persistent session survives a closed UI socket and attaches again without duplicates', async () => {
  await withBridge(async ({ connect, sessions, sockets }) => {
    const first = connect();
    const run = first.sessions.start('turn-1', process.execPath, ['-e', holdScript]);
    const before = collect(run);
    await waitFor(() => before.stdout === 'one\n', 'first output');
    const resumeFrom = run.lastSeq() + 1;

    // Closing the UI socket reports a connection error to the old handle but does not kill the process.
    sockets[0].close();
    await waitFor(() => before.error?.code === 'ECONNRESET', 'connection error');
    expect(before.exit).toBeNull();
    expect(sessions.status('turn-1').state).toBe('running');

    const second = connect();
    expect(await second.sessions.status('turn-1')).toMatchObject({ state: 'running' });
    const replay = second.sessions.attach('turn-1', 0);
    const all = collect(replay);
    expect(await replay.attached).toMatchObject({ truncated: false });
    expect(all.stdout).toBe('one\n');

    const resumed = second.sessions.attach('turn-1', resumeFrom);
    const tail = collect(resumed);
    await resumed.attached;
    expect(tail.stdout).toBe('');
    await resumed.end();
    await waitFor(() => all.exit && tail.exit, 'exit');
    expect(all.stdout).toBe('one\ntwo\n');
    expect(tail.stdout).toBe('two\n');
    expect(all.exit).toEqual({ code: 0, signal: null });
    // Exactly one process was ever spawned for this turn.
    expect(sessions.list().map(item => item.id)).toEqual(['turn-1']);
    expect(await second.sessions.status('turn-1')).toMatchObject({ state: 'exited', exit: [0, null] });
  });
});

test('a turn ID cannot be spawned twice and stopping one session leaves the other running', async () => {
  await withBridge(async ({ connect, sessions }) => {
    const platform = connect();
    const a = platform.sessions.start('a', process.execPath, ['-e', holdScript]);
    const b = platform.sessions.start('b', process.execPath, ['-e', holdScript]);
    const aState = collect(a);
    const bState = collect(b);
    await waitFor(() => aState.stdout === 'one\n' && bState.stdout === 'one\n', 'both started');

    const duplicate = platform.sessions.start('a', process.execPath, ['-e', holdScript]);
    const duplicateState = collect(duplicate);
    await waitFor(() => duplicateState.error?.code === 'EEXIST', 'duplicate rejected');
    expect(sessions.list().length).toBe(2);

    await platform.sessions.kill('a', 'SIGKILL');
    await waitFor(() => aState.exit, 'a stopped');
    expect(aState.exit?.signal).toBe('SIGKILL');
    expect(sessions.status('b').state).toBe('running');
    expect(bState.exit).toBeNull();
  });
});

test('a missing session reports missing and the attach fails instead of respawning', async () => {
  await withBridge(async ({ connect, sessions }) => {
    const platform = connect();
    expect(await platform.sessions.status('ghost')).toEqual({ state: 'missing' });
    const handle = platform.sessions.attach('ghost');
    const state = collect(handle);
    expect(await handle.attached).toBeNull();
    expect(state.error?.code).toBe('ESRCH');
    expect(sessions.list()).toEqual([]);
  });
});

test('output beyond the buffer limit is dropped oldest-first and flagged as truncated', async () => {
  const { createSessionHost } = await import('../../src/platform/session-host.js');
  const listeners: Partial<Record<OutputChannel, (chunk: string) => void>> = {};
  const fake = mockPlatform({
    proc: {
      spawn: () => mockProcessHandle({
        pid: Promise.resolve(1),
        onOutput: (channel, listener) => { listeners[channel] = listener; },
      }),
    },
  });
  const host = createSessionHost({ platform: fake, limits: { bufferBytes: 6 } });
  host.start('t', '/bin/x', []);
  for (const text of ['aaa', 'bbb', 'ccc']) must(listeners.stdout, 'stdout listener')(text);
  const seen: Array<[string, unknown]> = [];
  const info = host.attach('t', 0, (event, args) => seen.push([event, args[0]]));
  expect(info.truncated).toBe(true);
  expect(info.firstSeq).toBe(1);
  expect(seen).toEqual([['stdout', 'bbb'], ['stdout', 'ccc']]);
  must(listeners.stdout, 'stdout listener')('ddd');
  expect(seen.at(-1)).toEqual(['stdout', 'ddd']);
});

test('an agent turn started with a session key can be re-attached after the UI socket closes', async () => {
  const { runAgent, attachAgent } = await import('../../src/core/agents/common.js');
  const script = `
    const lines = ['{"type":"thread.started","thread_id":"t-1"}', 'one', 'two'];
    console.log(lines[0]);
    console.log(JSON.stringify({ type: 'item.completed', item: { id: 'a', type: 'agent_message', text: 'jawaban' } }));
    process.stdin.resume();
    process.stdin.on('data', () => console.log(JSON.stringify({ type: 'turn.completed', usage: {} })));
    process.stdin.on('end', () => { console.log(JSON.stringify({ type: 'turn.completed', usage: {} })); process.exit(0); });
  `;
  const { parseLine } = await import('../../src/core/agents/codex.js');
  await withBridge(async ({ connect, sessions, sockets }) => {
    const first = connect();
    const events: AgentEvent[] = [];
    const stream = runAgent(first, { prompt: 'x', cwd: '/tmp', sessionKey: 'turn-9' }, 'codex',
      async () => [process.execPath, ['-e', script]], parseLine, undefined);
    const reader = (async () => { for await (const event of stream) events.push(event); })();
    await waitFor(() => sessions.list().length === 1 && (sessions.status('turn-9').lastSeq ?? -1) >= 1, 'agent output');
    sockets[0]?.close();
    await reader.catch(() => {});
    expect(sessions.list().length).toBe(1);

    const second = connect();
    const replay: AgentEvent[] = [];
    const attached = (async () => {
      for await (const event of attachAgent(second, { cwd: '/tmp', prompt: '', sessionKey: 'turn-9' }, 'codex', parseLine)) replay.push(event);
    })();
    await waitFor(() => replay.some(event => event.type === 'text'), 'replayed answer');
    await second.sessions.kill('turn-9', 'SIGKILL');
    await attached;
    expect(replay.find(event => event.type === 'session')?.sessionId).toBe('t-1');
    expect(replay.filter(event => event.type === 'text').map(event => event.delta).join('')).toBe('jawaban');
    expect(sessions.list().length).toBe(1);

    const ghost: AgentEvent[] = [];
    for await (const event of attachAgent(second, { cwd: '/tmp', prompt: '', sessionKey: 'nope' }, 'codex', parseLine)) ghost.push(event);
    expect(ghost).toEqual([
      { type: 'error', code: 'ESRCH', message: expect.any(String) }, { type: 'done', status: 'error' },
    ]);
  });
});

test('two followers of one session each get every chunk once and one terminal event', async () => {
  const { createSessionHost } = await import('../../src/platform/session-host.js');
  const listeners: Partial<Record<OutputChannel, (chunk: string) => void>> = {};
  const exitBox: { fn: ((code: number | null, signal: string | null) => void) | null } = { fn: null };
  const kills: Array<KillSignal | undefined> = [];
  const fake = mockPlatform({
    proc: {
      spawn: () => mockProcessHandle({
        pid: Promise.resolve(1),
        onOutput: (channel, listener) => { listeners[channel] = listener; },
        onExit: listener => { exitBox.fn = listener; },
        kill: async signal => { kills.push(signal); },
      }),
    },
  });
  const host = createSessionHost({ platform: fake });
  host.start('t', '/bin/x', []);
  must(listeners.stdout, 'stdout listener')('one');
  const seen: { a: Array<[string, unknown]>; b: Array<[string, unknown]> } = { a: [], b: [] };
  // Tab A follows from the start; tab B reloads later and replays from the beginning.
  host.attach('t', 0, (event, args) => seen.a.push([event, args[0]]));
  must(listeners.stdout, 'stdout listener')('two');
  host.attach('t', 0, (event, args) => seen.b.push([event, args[0]]));
  must(listeners.stdout, 'stdout listener')('three');
  must(exitBox.fn, 'exit listener')(0, null);
  // A late attach after the end gets the replay and the single terminal event, with nothing to follow.
  const late: Array<[string, unknown]> = [];
  host.attach('t', 0, (event, args) => late.push([event, args[0]]));
  const expected: Array<[string, unknown]> = [['stdout', 'one'], ['stdout', 'two'], ['stdout', 'three'], ['exit', 0]];
  expect(seen.a).toEqual(expected);
  expect(seen.b).toEqual(expected);
  expect(late).toEqual(expected);
  await host.kill('t');
  expect(kills).toEqual([]);
  expect(host.list()).toHaveLength(1);
});

test('Stop from a second tab after the first tab is gone ends the turn exactly once', async () => {
  await withBridge(async ({ connect, sessions, sockets }) => {
    const first = connect();
    const run = first.sessions.start('turn-3', process.execPath, ['-e', holdScript]);
    const before = collect(run);
    await waitFor(() => before.stdout === 'one\n', 'first output');
    sockets[0]?.close();
    await waitFor(() => before.error?.code === 'ECONNRESET', 'connection error');

    const second = connect();
    const replay = second.sessions.attach('turn-3', 0);
    const state = collect(replay);
    await replay.attached;
    await second.sessions.kill('turn-3', 'SIGKILL');
    await waitFor(() => state.exit, 'stopped');
    expect(state.exit?.signal).toBe('SIGKILL');
    expect(sessions.list()).toHaveLength(1);
  });
});

test('a replayed Claude turn ends after its result even though the CLI waits for stdin to close', async () => {
  const { attachAgent } = await import('../../src/core/agents/common.js');
  const { parseLine } = await import('../../src/core/agents/claude.js');
  const script = `
    console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: 's-1' }));
    console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'pong', session_id: 's-1' }));
    process.stdin.resume();
    process.stdin.on('end', () => process.exit(0));
  `;
  await withBridge(async ({ connect, sessions }) => {
    const owner = connect();
    owner.sessions.start('claude-1', process.execPath, ['-e', script]);
    await waitFor(() => (sessions.status('claude-1').lastSeq ?? -1) >= 0, 'result output');
    await new Promise(done => setTimeout(done, 100));
    const events: AgentEvent[] = [];
    const replay = (async () => {
      for await (const event of attachAgent(connect(), { cwd: '/tmp', prompt: '', sessionKey: 'claude-1' }, 'claude', parseLine)) {
        events.push(event);
      }
    })();
    await Promise.race([replay, new Promise((_, reject) => setTimeout(() => reject(new Error('replay hung')), 3000))]);
    expect(events.at(-1)).toEqual({ type: 'done', status: 'success' });
    expect(events.filter(event => event.type === 'done')).toHaveLength(1);
    expect(sessions.status('claude-1').state).toBe('exited');
  });
});

test('Claude Tanya after a reload can answer a pending request exactly once and does not replay the card', async () => {
  const claude = await import('../../src/core/agents/claude.js');
  const script = `
    console.log(JSON.stringify({type:'control_request',request_id:'r1',request:{
      subtype:'can_use_tool',tool_name:'Bash',input:{command:'pwd'}}}));
    for await (const line of console) {
      if (!line.trim()) continue;
      const { response } = JSON.parse(line);
      if (response?.subtype !== 'success' || response.request_id !== 'r1'
        || response.response.behavior !== 'allow' || response.response.updatedInput.command !== 'pwd') process.exit(2);
      console.log(JSON.stringify({type:'result',subtype:'success',result:'selesai'}));
    }
  `;
  await withBridge(async ({ connect, sockets }) => {
    const first = connect();
    const run = first.sessions.start('ask', process.execPath, ['-e', script], { claudeControl: true });
    const before = collect(run);
    await waitFor(() => before.stdout.includes('control_request'), 'request');
    sockets[0]?.close();
    const next = connect();
    async function replay() {
      const state: { answer: ((id: string, allow: boolean, message?: string) => boolean) | null } = { answer: null };
      const events: AgentEvent[] = [];
      for await (const event of claude.attach(next, {
        cwd: '/tmp', prompt: '', sessionKey: 'ask', permission: 'ask', onApproval: fn => { state.answer = fn; },
      })) {
        events.push(event);
        if (event.type === 'approval') {
          const answer = must(state.answer, 'approval responder');
          expect(answer(event.id, true)).toBe(true);
          expect(answer(event.id, true)).toBe(false);
        }
      }
      return events;
    }
    const events = await replay();
    expect(events.filter(event => event.type === 'approval')).toHaveLength(1);
    expect(events.at(-1)).toMatchObject({ type: 'done', status: 'success' });
    expect((await replay()).some(event => event.type === 'approval')).toBe(false);
  });
});
