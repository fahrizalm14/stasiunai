import { expect, test } from 'bun:test';
import { mkdir } from 'node:fs/promises';
import * as agy from '../../src/core/agents/agy.js';
import * as claude from '../../src/core/agents/claude.js';
import * as codex from '../../src/core/agents/codex.js';
import { lineBuffer, runAgent, stopProcess, STOP_GRACE_MS, type AgentEvent, type HostPlatform } from '../../src/core/agents/common.js';
import type { KillSignal, OutputChannel } from '../../src/platform/contract.js';
import { createFakePlatform } from '../../src/platform/fake.js';
import { createNodePlatform } from '../../src/platform/node.js';
import { mockProcessHandle, must } from '../platform/mock.js';
import { inTemp } from '../temp.js';

async function collect(events: AsyncIterable<AgentEvent>): Promise<AgentEvent[]> {
  const result: AgentEvent[] = [];
  for await (const event of events) result.push(event);
  return result;
}

const text = (events: AgentEvent[]) => events.filter(event => event.type === 'text').map(event => event.delta).join('');

test('line buffer handles CRLF, multiple records in one chunk, and an unterminated record', () => {
  const lines = lineBuffer();
  expect(lines.push('{"text":"po')).toEqual([]);
  expect(lines.push('ng"}\r')).toEqual([]);
  expect(lines.push('\n{"another":1}\nend')).toEqual(['{"text":"pong"}', '{"another":1}']);
  expect(lines.flush()).toEqual(['end']);
  expect(lines.flush()).toEqual([]);
});

for (const [name, agent] of Object.entries({ claude, codex, agy })) {
  test(`fake platform replays ${name} startup and resume with split chunks`, async () => {
    const fake = createFakePlatform({ delay: 0, chunkSize: 64 });
    const opts = { prompt: 'hello', cwd: '/test' };
    const turn1 = await collect(agent.run(fake, opts));
    const sessionId = turn1.find(event => event.type === 'session')?.sessionId;
    expect(sessionId).toBeTruthy();
    expect(text(turn1).trim()).toBe('pong');
    expect(turn1.filter(event => event.type === 'done')).toEqual([{ type: 'done', status: 'success' }]);

    const turn2 = await collect(agent.run(fake, { ...opts, sessionId }));
    expect(turn2.find(event => event.type === 'session')?.sessionId).toBe(sessionId);
    expect(text(turn2)).toContain('pong');
    expect(text(turn2).trim()).not.toBe('pong');
  });
}

test('fake filesystem supports append, directory rename and trash with collision', async () => {
  const { fs } = createFakePlatform({ files: { '~/work/file.txt': 'first' } });
  const home = await fs.home();
  await fs.appendText('~/work/file.txt', ' line');
  await fs.rename('~/work', '~/project');
  expect(await fs.exists('~/work')).toBe(false);
  expect(await fs.readText('~/project/file.txt')).toBe('first line');
  expect(await fs.list(home + '/project')).toEqual([
    { name: 'file.txt', isFile: true, isDirectory: false, isSymbolicLink: false },
  ]);
  await fs.trash('~/project/file.txt');
  await fs.writeText('~/project/file.txt', 'second');
  await fs.trash('~/project/file.txt');
  expect(await fs.readText('~/.Trash/file.txt')).toBe('first line');
  expect(await fs.readText('~/.Trash/file.txt-1')).toBe('second');
});

test('abort ends a running fake process, and pre-abort skips spawn', async () => {
  const abort = new AbortController();
  let spawns = 0;
  const platform = createFakePlatform({ delay: 10, chunkSize: 4 });
  const spawn = platform.proc.spawn;
  platform.proc.spawn = (...args) => { spawns++; return spawn(...args); };
  const opts = { cwd: '/test', prompt: 'hello', signal: abort.signal };
  const running = collect(codex.run(platform, opts));
  await Bun.sleep(40);
  abort.abort();
  const events = await running;
  expect(events.at(-1)).toEqual({ type: 'done', status: 'stopped' });
  expect(await collect(codex.run(platform, opts))).toEqual([{ type: 'done', status: 'stopped' }]);
  expect(spawns).toBe(1);
});

test('stop sends SIGINT once and escalates to SIGKILL after the grace period', async () => {
  expect(STOP_GRACE_MS).toBe(5_000);
  const abort = new AbortController();
  const signals: Array<KillSignal | undefined> = [];
  const killedBox: { done: (() => void) | null } = { done: null };
  const escalation = new Promise<void>(done => { killedBox.done = done; });
  const stop = stopProcess(mockProcessHandle({ async kill(signal) {
    signals.push(signal);
    if (signal === 'SIGKILL') killedBox.done?.();
  } }), abort.signal, 20);
  abort.abort();
  stop.stop();
  await Promise.resolve();
  expect(signals).toEqual(['SIGINT']);
  await escalation;
  expect(signals).toEqual(['SIGINT', 'SIGKILL']);
  stop.finish();
});

test('a process exit cancels scheduled escalation', async () => {
  const signals: Array<KillSignal | undefined> = [];
  const stop = stopProcess(mockProcessHandle({ async kill(signal) { signals.push(signal); } }), undefined, 10);
  stop.stop();
  await Promise.resolve();
  stop.finish();
  await Bun.sleep(25);
  expect(signals).toEqual(['SIGINT']);
});

test('process failure uses stderr, flushes final stdout line, and overrides optimistic done', async () => {
  const platform = createFakePlatform({ delay: 0, scenario: 'failure', loadSample: async name => {
    expect(name).toBe('codex-failure');
    return {
      stdout: '{"type":"turn.completed","usage":{"input_tokens":5,"output_tokens":1}}',
      stderr: '429 Usage limit reached', code: 1,
    };
  } });
  const events = await collect(codex.run(platform, { cwd: '/test', prompt: 'hello' }));
  expect(events.map(event => event.type)).toEqual(['usage', 'limit', 'error', 'done']);
  expect(events.at(-1)).toEqual({ type: 'done', status: 'error' });
});

test('Codex matches completed rollout usage across turns and ignores large tool output', () => inTemp(async home => {
  const threadId = '01a28842-8e8c-7ed1-be79-a29f85bde52e';
  const sessions = `${home}/.codex/sessions/2026/12/18`;
  const path = `${sessions}/rollout-2026-12-18T15-26-33-${threadId}.jsonl`;
  const usage = { input_tokens: 52_000, cached_input_tokens: 10_000, output_tokens: 600 };
  let reportedUsage = usage;
  const platform = createFakePlatform({ delay: 0, loadSample: async () => ({
    stdout: [
      { type: 'thread.started', thread_id: threadId },
      { type: 'turn.completed', usage: reportedUsage },
    ].map(record => JSON.stringify(record)).join('\n'),
    code: 0,
  }) });
  platform.fs.home = async () => home;
  // The locator looks for Bun and the Codex launcher under the home folder, so place them there.
  for (const file of [`${home}/.bun/bin/bun`, `${home}/.bun/install/global/node_modules/@openai/codex/bin/codex.js`]) {
    await platform.fs.mkdirp(file.slice(0, file.lastIndexOf('/')));
    await platform.fs.writeText(file, '');
  }
  platform.proc.run = createNodePlatform().proc.run;
  const tokenCount = (input_tokens: number, total_token_usage: Record<string, number>) => ({
    type: 'token_count', info: { last_token_usage: { input_tokens }, total_token_usage, model_context_window: 475_000 },
  });
  const timestamp = '2026-12-18T08:26:33.000Z';
  const start = { type: 'task_started' };
  const done = { type: 'task_complete' };
  const rollout = (payload: Record<string, unknown>) => ({ timestamp, type: 'event_msg', payload });
  const write = (records: Array<Record<string, unknown>>) => Bun.write(path, records.map(record => JSON.stringify(record)).join('\n') + '\n');
  const firstTurn = [
    rollout(start),
    rollout(tokenCount(15_000, { input_tokens: 15_000, output_tokens: 300 })),
    { timestamp, type: 'response_item', payload: { output: 'a'.repeat(17 * 1024 * 1024) } },
    rollout(tokenCount(37_000, usage)),
    rollout(done),
  ];
  const laterTotal = { input_tokens: 142_000, cached_input_tokens: 80_000, output_tokens: 1_000, reasoning_output_tokens: 50 };
  const laterTurn = [
    rollout(start),
    rollout(tokenCount(50_000, { input_tokens: 102_000, cached_input_tokens: 50_000, output_tokens: 850 })),
    rollout(tokenCount(40_000, laterTotal)),
    rollout(done),
  ];
  await mkdir(sessions, { recursive: true });
  const run = (sessionId?: string) => collect(codex.run(platform, { cwd: '/test', prompt: 'hello', sessionId }));

  await write([...firstTurn, ...laterTurn]);
  const events = await run();
  expect(events.at(-2)).toMatchObject({
    type: 'usage', usageScope: 'turn', inputTokens: 52_000, outputTokens: 600, contextTokens: 37_000, contextWindow: 475_000,
  });
  expect(events.at(-1)).toEqual({ type: 'done', status: 'success' });

  reportedUsage = { ...laterTotal, cache_write_input_tokens: 0 } as typeof usage;
  expect((await run(threadId)).at(-2)).toMatchObject({
    type: 'usage', usageScope: 'turn', inputTokens: 90_000, outputTokens: 400, cacheReadTokens: 70_000,
    cacheWriteTokens: 0, thinkingTokens: 50, contextTokens: 40_000, contextWindow: 475_000,
  });
  reportedUsage = usage;

  await write([...firstTurn, ...laterTurn].map(({ timestamp, ...record }, ordinal) => ({
    timestamp, ordinal, ...record,
  })));
  expect((await run()).at(-2)).toMatchObject({
    type: 'usage', contextTokens: 37_000, contextWindow: 475_000,
  });

  await write([...firstTurn, rollout(start), rollout(done)]);
  const ambiguous = await run();
  const ambUsage = ambiguous.findLast(event => event.type === 'usage');
  expect(ambUsage?.usageScope).toBe('session');
  expect(ambUsage?.contextTokens).toBeUndefined();

  await write(laterTurn);
  const mismatched = await run();
  expect(mismatched.findLast(event => event.type === 'usage')?.contextTokens).toBeUndefined();
}));

test('Codex keeps stdin prompts and tool traces out of chat on success and failure', async () => {
  const noise = [
    'Reading additional input from stdin. Close stdin to start the turn.',
    '\x1b[31m2026-12-19T13:00:40.235169Z ERROR\x1b[0m codex_core::tools::router: error=exec_command failed: CreateProcess {',
    '  message: Rejected("private command with quota in its text")',
    '}',
  ].join('\r\n');
  for (const [code, stderr, expected] of [
    [0, noise, null],
    [1, noise, 'Proses keluar dengan kode 1.'],
    [1, noise + '\nerror: Invalid model', 'error: Invalid model'],
    [1, noise + '\n429 Usage limit reached', '429 Usage limit reached'],
    [1, noise.split('\r\n')[1] + 'x'.repeat(33000) + 'private command\nmore private text', 'Proses keluar dengan kode 1.'],
  ] as const) {
    const platform = createFakePlatform({ delay: 0, chunkSize: 128, loadSample: async () => ({
      stdout: '{"type":"turn.completed"}', stderr, code,
    }) });
    const events = await collect(codex.run(platform, { cwd: '/test', prompt: 'answer' }));
    expect(events.filter(event => event.type === 'info')).toEqual([]);
    expect(events.find(event => event.type === 'error')?.message ?? null).toBe(expected);
    expect(events.some(event => event.type === 'limit')).toBe(expected?.startsWith('429') ?? false);
    const last = events.at(-1);
    expect(last?.type === 'done' ? last.status : undefined).toBe(code ? 'error' : 'success');
  }
});

test('Codex shows successful stderr as info while JSON failures remain errors on exit zero', async () => {
  const warning = '[ECLI] This session was recorded with model old but is resuming with new.';
  for (const failure of [null, { type: 'error', message: 'Request failed' },
    { type: 'turn.failed', error: { message: 'Request failed' } }]) {
    const platform = createFakePlatform({ delay: 0, chunkSize: 21, loadSample: async () => ({
      stdout: [
        { type: 'item.completed', item: { type: 'agent_message', id: 'm', text: '4721' } },
        failure?.type === 'turn.failed' ? failure : { type: 'turn.completed' },
        ...(failure?.type === 'error' ? [failure] : []),
      ].map(record => JSON.stringify(record)).join('\n'),
      stderr: warning, code: 0,
    }) });
    const events = await collect(codex.run(platform, { cwd: '/test', prompt: 'answer' }));
    expect(text(events)).toBe('4721');
    expect(events.at(-1)).toEqual({ type: 'done', status: failure ? 'error' : 'success' });
    expect(events.filter(event => event.type === 'info')).toEqual(failure ? [] : [{ type: 'info', message: warning }]);
    expect(events.some(event => event.type === 'error')).toBe(Boolean(failure));
  }
});

test('the per-platform agent limit frees slots on exit', async () => {
  const platform = createFakePlatform({ delay: 20, loadSample: async () => ({
    stdout: '{"type":"turn.completed"}\n',
  }) });
  const opts = { cwd: '/test', prompt: 'hello' };
  const active = Array.from({ length: 8 }, () => collect(codex.run(platform, opts)));
  expect(await collect(codex.run(platform, opts))).toEqual([
    { type: 'error', code: 'EAGAIN', message: 'Delapan agen sedang berjalan.' },
    { type: 'done', status: 'error' },
  ]);
  await Promise.all(active);
  expect((await collect(codex.run(platform, opts))).at(-1)).toEqual({ type: 'done', status: 'success' });
});

test('a home-relative cwd is expanded for the process and CLI flag', async () => {
  const platform = createFakePlatform({ delay: 0, scenario: ({ cmd, args }) => {
    expect(cmd).toBe('/home/stasiunai/.bun/bin/bun');
    expect(args[args.indexOf('-C') + 1]).toBe('/home/stasiunai/project');
    return 'turn1';
  } });
  const spawn = platform.proc.spawn;
  platform.proc.spawn = (cmd, args, opts) => {
    expect(opts?.cwd).toBe('/home/stasiunai/project');
    return spawn(cmd, args, opts);
  };
  const events = await collect(codex.run(platform, { cwd: '~/project', prompt: 'hello' }));
  expect(text(events)).toBe('pong');
});

test('a parser exception during a chunk or final flush still drains and ends the turn', async () => {
  const build = async (): Promise<[string, string[]]> => ['/test/claude', []];
  for (const stdout of ['bad\ngood\n', 'good\nbad']) {
    const fake = createFakePlatform({ delay: 0, loadSample: async () => ({ stdout }) });
    const events = await collect(runAgent(fake, { cwd: '/test', prompt: 'hello' }, 'claude', build, line => {
      if (line === 'bad') throw new Error('Unexpected record');
      return [{ type: 'text', delta: line }, { type: 'done', status: 'success' }];
    }));
    expect(text(events)).toBe('good');
    expect(events.find(event => event.type === 'error')?.code).toBe('EPROTO');
    expect(events.at(-1)).toEqual({ type: 'done', status: 'error' });
  }
});

test('Stop releases the agent slot and reports a timeout if the host stays silent', async () => {
  const fake = createFakePlatform({ delay: 10 });
  const spawn = fake.proc.spawn;
  const abort = new AbortController();
  const signals: Array<KillSignal | undefined> = [];
  fake.proc.spawn = () => {
    fake.proc.spawn = spawn;
    queueMicrotask(() => abort.abort());
    return mockProcessHandle({
      async kill(signal) { signals.push(signal); },
    });
  };
  const opts = { cwd: '/test', prompt: 'hello' };
  const events = await collect(claude.run(fake, { ...opts, signal: abort.signal }));
  expect(signals).toEqual(['SIGINT', 'SIGKILL']);
  expect(events[0]).toMatchObject({ type: 'error', code: 'ETIMEDOUT' });
  expect(events.at(-1)).toEqual({ type: 'done', status: 'error' });
  const next = await Promise.all(Array.from({ length: 8 }, () => collect(claude.run(fake, opts))));
  expect(next.map(result => {
    const last = result.at(-1);
    return last?.type === 'done' ? last.status : undefined;
  })).toEqual(Array(8).fill('success'));
}, 9_000);

test('the fake Codex only detects resume at the subcommand position', async () => {
  const fake = createFakePlatform({ delay: 0 });
  const opts = { cwd: '/test', prompt: 'resume', model: 'resume' };
  expect(text(await collect(codex.run(fake, opts)))).toBe('pong');
  expect(text(await collect(codex.run(fake, { ...opts, sessionId: 'previous-session' })))).not.toBe('pong');
});

test('unsupported remote options never spawn Claude or Codex locally', async () => {
  const fake = createFakePlatform();
  fake.proc.spawn = () => { throw new Error('Must not spawn'); };
  for (const adapter of [claude, codex]) {
    const events = await collect(adapter.run(fake, { cwd: '/test', prompt: 'remote', remote: true }));
    expect(events[0]).toMatchObject({ code: 'ENOSYS' });
    expect(events.at(-1)).toEqual({ type: 'done', status: 'error' });
  }
});

test('the single dash sentinel sends the literal Codex prompt via stdin', async () => {
  const fake = createFakePlatform({ delay: 0 });
  const spawn = fake.proc.spawn;
  const calls: string[] = [];
  fake.proc.spawn = (...args) => {
    expect(args[1].slice(-2)).toEqual(['--', '-']);
    const handle = spawn(...args);
    handle.write = async text => { calls.push(text); };
    handle.end = async () => { calls.push('end'); };
    return handle;
  };
  await collect(codex.run(fake, { cwd: '/test', prompt: '-' }));
  expect(calls).toEqual(['-', 'end']);
});

interface ScriptedMessage {
  message: { content: string };
}

interface ScriptedIo {
  stdout: Array<(chunk: string) => void>;
  exit: Array<(code: number | null, signal: string | null) => void>;
  written: ScriptedMessage[];
  ended: boolean;
  emit: (record: Record<string, unknown>) => void;
}

/**
 * A scripted Claude process that behaves like CLI 2.1.346 with --input-format stream-json
 * (recorded with a live probe): user lines on stdin are replayed when Claude reads them, after the
 * current tool calls; a line that arrives after the result starts one more turn in the same process.
 */
function scriptedClaude(fake: ReturnType<typeof createFakePlatform>, script: { onWrite?: (io: ScriptedIo, line: ScriptedMessage) => void | Promise<void> }): ScriptedIo {
  const io: ScriptedIo = { stdout: [], exit: [], written: [], ended: false, emit: () => {} };
  io.emit = record => io.stdout.forEach(fn => fn(`${JSON.stringify(record)}\n`));
  fake.proc.spawn = () => mockProcessHandle({
    onOutput(type, fn) { if (type === 'stdout') io.stdout.push(fn); },
    onExit(fn) { io.exit.push(fn); },
    async write(data) {
      const parsed = JSON.parse(data) as ScriptedMessage;
      io.written.push(parsed);
      await script.onWrite?.(io, parsed);
    },
    async end() { io.ended = true; queueMicrotask(() => io.exit.forEach(fn => fn(0, null))); },
    async kill() { io.exit.forEach(fn => fn(null, 'SIGINT')); },
  });
  return io;
}

const replay = (text: string) => ({ type: 'user', isReplay: true, message: { role: 'user', content: text } });

for (const [changedOptions, expectedFlag] of [
  [{ protectWrites: true }, '--settings='],
  [{ sideChat: true }, '--fork-session'],
  [{ onApproval: () => false }, '--permission-prompt-tool'],
] as const) {
  test(`Claude starts a new process when ${expectedFlag} changes`, async () => {
    const fake = createFakePlatform({ delay: 0 });
    const spawns: string[][] = [];
    fake.proc.spawn = (_cmd, args) => {
      spawns.push(args);
      const boxes: {
        output: ((chunk: string) => void) | null;
        exit: ((code: number | null, signal: string | null) => void) | null;
      } = { output: null, exit: null };
      return mockProcessHandle({
        onOutput(type, fn) { if (type === 'stdout') boxes.output = fn; },
        onExit(fn) { boxes.exit = fn; },
        async write(data) {
          const line = JSON.parse(data) as ScriptedMessage;
          for (const record of [
            { type: 'system', subtype: 'init', session_id: 'permission-session' },
            replay(line.message.content),
            { type: 'result', subtype: 'success', result: 'Selesai' },
          ]) boxes.output?.(`${JSON.stringify(record)}\n`);
        },
        async end() { queueMicrotask(() => boxes.exit?.(0, null)); },
      });
    };
    const opts = { cwd: '/test', prompt: 'Mulai', permission: 'ask' as const, keepAlive: true, warmIdleMs: 100 };
    await collect(claude.run(fake, opts));
    const result = await collect(claude.run(fake, {
      ...opts, sessionId: 'permission-session', ...changedOptions,
    }));
    expect(result.at(-1)).toEqual({ type: 'done', status: 'success' });
    expect(spawns).toHaveLength(2);
    expect(spawns[1]?.some(arg => arg.startsWith(expectedFlag))).toBe(true);
  });
}

for (const keepAlive of [false, true]) {
  test(`Claude delivers a late task completion to its original turn (warm: ${keepAlive})`, async () => {
    const fake = createFakePlatform({ delay: 0 });
    const late: AgentEvent[] = [];
    const io = scriptedClaude(fake, {
      onWrite(io, line) {
        if (io.written.length === 1) {
          io.emit({ type: 'system', subtype: 'init', session_id: 'background-session' });
          io.emit(replay(line.message.content));
          io.emit({ type: 'stream_event', event: {
            type: 'content_block_start', index: 0,
            content_block: { type: 'tool_use', id: 'test-task', name: 'Bash', input: {} },
          } });
          io.emit({ type: 'assistant', message: { content: [
            { type: 'tool_use', id: 'test-task', name: 'Bash', input: { command: 'sleep 1', run_in_background: true } },
          ] } });
          io.emit({ type: 'result', subtype: 'success', result: 'Mulai tes' });
          return;
        }
        io.emit(replay(line.message.content));
        io.emit({ type: 'result', subtype: 'success', result: 'Balasan pengguna' });
      },
    });
    const first = await collect(claude.run(fake, {
      cwd: '/test', prompt: 'Mulai', keepAlive, warmIdleMs: 20, onBackgroundStep: event => late.push(event),
    }));
    expect(first).toContainEqual(expect.objectContaining({ key: 'test-task', state: 'running', background: true }));
    expect(first.at(-1)).toEqual({ type: 'done', status: 'success' });
    expect(io.ended).toBe(false);
    io.emit({ type: 'system', subtype: 'task_notification', tool_use_id: 'test-task', status: 'completed', summary: 'Tes selesai' });
    io.emit({ type: 'assistant', message: { content: [{ type: 'text', text: 'Pesan otomatis' }] } });
    io.emit({ type: 'result', subtype: 'success', result: 'Hasil otomatis' });
    expect(late).toContainEqual(expect.objectContaining({ key: 'test-task', detail: 'Tes selesai', state: 'done' }));
    expect(late.filter(event => event.type === 'text').map(event => event.delta).join('')).toBe('\n\nPesan otomatis');
    expect(late.filter(event => event.type === 'done')).toEqual([{ type: 'done', status: 'success' }]);
    if (keepAlive) {
      const next = await collect(claude.run(fake, { cwd: '/test', prompt: 'Lanjut', sessionId: 'background-session', keepAlive, warmIdleMs: 20 }));
      expect(text(next)).toBe('Balasan pengguna');
      expect(next.filter(event => event.type === 'done')).toHaveLength(1);
    } else {
      await Bun.sleep(0);
      expect(io.ended).toBe(true);
    }
  });
}

test('Claude delivers background task interruption when its CLI process exits', async () => {
  const fake = createFakePlatform({ delay: 0 });
  const late: AgentEvent[] = [];
  const io = scriptedClaude(fake, {
    onWrite(io, line) {
      if (io.written.length !== 1) return;
      io.emit({ type: 'system', subtype: 'init', session_id: 'exit-session' });
      io.emit(replay(line.message.content));
      io.emit({ type: 'assistant', message: { content: [
        { type: 'tool_use', id: 'exit-task', name: 'Bash', input: { command: 'sleep 1', run_in_background: true } },
      ] } });
      io.emit({ type: 'result', subtype: 'success', result: 'Mulai' });
    },
  });
  const first = await collect(claude.run(fake, {
    cwd: '/test', prompt: 'Mulai', onBackgroundStep: event => late.push(event),
  }));
  expect(first).toContainEqual(expect.objectContaining({ key: 'exit-task', state: 'running', background: true }));
  expect(late).toEqual([]);
  io.exit.forEach(fn => fn(1, null));
  expect(late).toEqual([expect.objectContaining({
    key: 'exit-task', state: 'error', background: true, backgroundInterrupted: true,
  })]);
});

test('Claude reads a message added during tool calls in the same turn and closes stdin after the result', async () => {
  const fake = createFakePlatform({ delay: 0 });
  const sendBox: { send: ((text: string, id: string) => boolean) | null } = { send: null };
  const io = scriptedClaude(fake, {
    async onWrite(io, line) {
      if (io.written.length === 1) {
        io.emit({ type: 'system', subtype: 'init', session_id: 's-1' });
        io.emit(replay(line.message.content));
        io.emit({ type: 'assistant', message: { id: 'a1', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'sleep 3' } }] } });
        queueMicrotask(() => sendBox.send?.('Sebutkan PISANG.', 'q-1'));
        return;
      }
      io.emit({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: '' }] } });
      io.emit(replay(line.message.content));
      io.emit({ type: 'assistant', message: { id: 'a2', content: [{ type: 'text', text: 'selesai PISANG' }] } });
      io.emit({ type: 'result', subtype: 'success', result: 'selesai PISANG', session_id: 's-1' });
    },
  });
  const inputs: boolean[] = [];
  const events = await collect(claude.run(fake, {
    cwd: '/test', prompt: 'jalankan sleep', onInput: fn => { inputs.push(Boolean(fn)); if (fn) sendBox.send = fn; },
  }));
  expect(io.written.map(line => line.message.content)).toEqual(['jalankan sleep', 'Sebutkan PISANG.']);
  const added = events.filter(event => event.type === 'step' && event.kind === 'input');
  expect(added).toEqual([{ type: 'step', kind: 'input', title: 'Pesan tambahan', detail: 'Sebutkan PISANG.', state: 'done', info: { inputId: 'q-1' } as import('../../src/core/types.js').StepInfo }]);
  expect(events.filter(event => event.type === 'done')).toEqual([{ type: 'done', status: 'success' }]);
  expect(io.ended).toBe(true);
  expect(inputs).toEqual([true, false]);
  // Input is closed once the turn is over.
  expect(must(sendBox.send, 'input sender')('telat', 'q-2')).toBe(false);
});

test('a message sent just before the result gets its own pass and the turn ends once, with a text break', async () => {
  const fake = createFakePlatform({ delay: 0 });
  const sendBox: { send: ((text: string, id: string) => boolean) | null } = { send: null };
  scriptedClaude(fake, {
    async onWrite(io, line) {
      if (io.written.length === 1) {
        io.emit({ type: 'system', subtype: 'init', session_id: 's-2' });
        io.emit(replay(line.message.content));
        io.emit({ type: 'assistant', message: { id: 'a1', content: [{ type: 'text', text: 'Tokyo.' }] } });
        sendBox.send?.('Tambah PISANG.', 'q-1');
        return;
      }
      io.emit({ type: 'result', subtype: 'success', result: 'Tokyo.', session_id: 's-2' });
      io.emit({ type: 'system', subtype: 'init', session_id: 's-2' });
      io.emit(replay(line.message.content));
      io.emit({ type: 'assistant', message: { id: 'a2', content: [{ type: 'text', text: 'PISANG' }] } });
      io.emit({ type: 'result', subtype: 'success', result: 'PISANG', session_id: 's-2' });
    },
  });
  const events = await collect(claude.run(fake, { cwd: '/test', prompt: 'ibu kota Jepang?', onInput: fn => { if (fn) sendBox.send = fn; } }));
  expect(text(events)).toBe('Tokyo.\n\nPISANG');
  expect(events.filter(event => event.type === 'done')).toEqual([{ type: 'done', status: 'success' }]);
});

test('keepAlive reuses the warm agy process across turns and retires it when settings change or idle expires', async () => {
  const fake = createFakePlatform({ delay: 0 });
  const processes: Array<{ stdout: Array<(chunk: string) => void>; exit: Array<(code: number | null, signal: string | null) => void>; written: string[]; ended: boolean }> = [];
  fake.proc.spawn = () => {
    const io: (typeof processes)[number] = { stdout: [], exit: [], written: [], ended: false };
    processes.push(io);
    return mockProcessHandle({
      onOutput(type, fn) { if (type === 'stdout') io.stdout.push(fn); },
      onExit(fn) { io.exit.push(fn); },
      async write(data) {
        const msg = JSON.parse(data) as ScriptedMessage;
        io.written.push(msg.message.content);
        const turn = io.written.length;
        const emit = (record: Record<string, unknown>) => io.stdout.forEach(fn => fn(`${JSON.stringify(record)}\n`));
        if (turn === 1) emit({ event: 'init', conversation_id: 'agy-warm-1' });
        emit({ event: 'step_update', step_update: { step_index: turn * 2, step_type: 'user_input', state: 'DONE' } });
        emit({ event: 'step_update', step_update: { step_index: turn * 2 + 1, step_type: 'agent_response', text_delta: `balas-${turn}` } });
        emit({ event: 'result', result: { conversation_id: 'agy-warm-1', status: 'SUCCESS', response: `balas-${turn}` } });
      },
      async end() {
        io.ended = true;
        queueMicrotask(() => io.exit.forEach(fn => fn(0, null)));
      },
      async kill() {
        io.ended = true;
        io.exit.forEach(fn => fn(null, 'SIGINT'));
      },
    });
  };

  const first = await collect(agy.run(fake, {
    cwd: '/test', prompt: 'satu', permission: 'edit', keepAlive: true, warmIdleMs: 40,
  }));
  expect(text(first)).toBe('balas-1');
  expect(processes).toHaveLength(1);
  expect(processes[0]?.ended).toBe(false);

  // Turn 2 with the same session & settings reuses the warm process (zero respawn).
  const second = await collect(agy.run(fake, {
    cwd: '/test', prompt: 'dua', sessionId: 'agy-warm-1', permission: 'edit', keepAlive: true, warmIdleMs: 40,
  }));
  expect(text(second)).toBe('balas-2');
  expect(processes).toHaveLength(1);
  expect(processes[0]?.written).toEqual(['satu', 'dua']);

  // Turn 3 with changed permission retires the old warm process and spawns a new one.
  const third = await collect(agy.run(fake, {
    cwd: '/test', prompt: 'tiga', sessionId: 'agy-warm-1', permission: 'full', keepAlive: true, warmIdleMs: 30,
  }));
  expect(text(third)).toBe('balas-1');
  expect(processes).toHaveLength(2);
  expect(processes[0]?.ended).toBe(true);
  expect(processes[1]?.ended).toBe(false);

  // Idle timeout automatically closes the parked process.
  await Bun.sleep(60);
  expect(processes[1]?.ended).toBe(true);
});

test('agy.prewarm boots an idle process before Turn 1, replays early init, and retires on config change', async () => {
  const fake = createFakePlatform({ delay: 0 });
  const processes: Array<{ stdout: Array<(chunk: string) => void>; exit: Array<(code: number | null, signal: string | null) => void>; written: string[]; ended: boolean }> = [];
  fake.proc.spawn = () => {
    const io: (typeof processes)[number] = { stdout: [], exit: [], written: [], ended: false };
    processes.push(io);
    const emit = (record: Record<string, unknown>) => io.stdout.forEach(fn => fn(`${JSON.stringify(record)}\n`));
    // Real agy emits init during startup before receiving any user stdin line.
    queueMicrotask(() => {
      if (!io.ended) emit({ event: 'init', conversation_id: `agy-prewarm-${processes.length}` });
    });
    return mockProcessHandle({
      onOutput(type, fn) { if (type === 'stdout') io.stdout.push(fn); },
      onExit(fn) { io.exit.push(fn); },
      async write(data) {
        const msg = JSON.parse(data) as ScriptedMessage;
        io.written.push(msg.message.content);
        const id = `agy-prewarm-${processes.indexOf(io) + 1}`;
        emit({ event: 'step_update', step_update: { step_index: 1, step_type: 'user_input', state: 'DONE' } });
        emit({ event: 'step_update', step_update: { step_index: 2, step_type: 'agent_response', text_delta: 'cepat' } });
        emit({ event: 'result', result: { conversation_id: id, status: 'SUCCESS', response: 'cepat' } });
      },
      async end() {
        io.ended = true;
        queueMicrotask(() => io.exit.forEach(fn => fn(0, null)));
      },
      async kill() {
        io.ended = true;
        io.exit.forEach(fn => fn(null, 'SIGINT'));
      },
    });
  };

  expect(await agy.prewarm(fake, { cwd: '/test', prompt: '', permission: 'read-only', model: 'gemini-4-neon-medium', warmIdleMs: 200 })).toBe(true);
  // Duplicate prewarm for the same config is a no-op.
  expect(await agy.prewarm(fake, { cwd: '/test', prompt: '', permission: 'read-only', model: 'gemini-4-neon-medium', warmIdleMs: 200 })).toBe(false);
  expect(processes).toHaveLength(1);
  // Wait for early init to arrive while idle.
  await Bun.sleep(10);

  // Turn 1 reuses the pre-warmed process with zero respawn and still receives the session event.
  const turn1 = await collect(agy.run(fake, {
    cwd: '/test', prompt: 'halo', permission: 'read-only', model: 'gemini-4-neon-medium', keepAlive: true, warmIdleMs: 30,
  }));
  expect(processes).toHaveLength(1);
  expect(processes[0]?.written).toEqual(['halo']);
  expect(turn1.find(event => event.type === 'session')).toEqual({ type: 'session', sessionId: 'agy-prewarm-1' });
  expect(text(turn1)).toBe('cepat');
  await Bun.sleep(50);
  expect(processes[0]?.ended).toBe(true);

  // Changing config retires the old unused pre-warmed process instead of leaking it.
  expect(await agy.prewarm(fake, { cwd: '/test', prompt: '', permission: 'read-only', model: 'gemini-4-neon-low', warmIdleMs: 200 })).toBe(true);
  expect(await agy.prewarm(fake, { cwd: '/test', prompt: '', permission: 'read-only', model: 'gemini-4-neon-high', warmIdleMs: 30 })).toBe(true);
  expect(processes[1]?.ended).toBe(true);
  expect(processes[2]?.ended).toBe(false);
  await Bun.sleep(50);
  expect(processes[2]?.ended).toBe(true);

  // Hosts with persistent sessions (browser bridge) skip prewarm because warm pool is disabled there.
  const bridgeLike: HostPlatform = {
    ...fake,
    sessions: {
      start: () => { throw new Error('Unexpected start'); },
      attach: () => { throw new Error('Unexpected attach'); },
      status: async () => ({ state: 'missing' }),
      list: async () => [],
      kill: async () => {},
    },
  };
  expect(await agy.prewarm(bridgeLike, { cwd: '/test', prompt: '', permission: 'read-only' })).toBe(false);
});

test('Codex one-shot releases the main answer at turn.completed and keeps subtask updates until exit', async () => {
  const platform = createFakePlatform({ delay: 0 });
  const listeners: Record<OutputChannel, Array<(chunk: string) => void>> & {
    exit: Array<(code: number | null, signal: string | null) => void>;
    error: Array<(error: Error) => void>;
  } = { stdout: [], stderr: [], exit: [], error: [] };
  const handle = mockProcessHandle({
    onOutput(name, listener) { listeners[name].push(listener); },
    onExit(listener) { listeners.exit.push(listener); },
    onError(listener) { listeners.error.push(listener); },
    async kill() { listeners.exit.forEach(listener => listener(null, 'SIGINT')); },
  });
  platform.proc.spawn = () => handle;
  const emit = (record: Record<string, unknown>) => listeners.stdout.forEach(listener => listener(`${JSON.stringify(record)}\n`));
  const later: Array<() => void> = [];
  const backgroundSteps: AgentEvent[] = [];
  setTimeout(() => {
    emit({ type: 'thread.started', thread_id: 't-1' });
    emit({ type: 'item.started', item: { type: 'collab_tool_call', id: 'c-1', tool: 'spawn_agent', status: 'in_progress', prompt: 'Cek latar', receiver_thread_ids: ['sub-1'] } });
    emit({ type: 'item.completed', item: { type: 'agent_message', id: 'm-1', text: 'Jawaban utama' } });
    emit({ type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } });
    later.push(() => emit({ type: 'item.completed', item: { type: 'collab_tool_call', id: 'c-2', tool: 'wait', status: 'completed', agents_states: { 'sub-1': { status: 'completed', message: 'Selesai' } } } }));
    later.push(() => listeners.exit.forEach(listener => listener(0, null)));
  }, 0);

  const events = await collect(codex.run(platform, { cwd: '/test', prompt: 'hello', onBackgroundStep: step => backgroundSteps.push(step) }));
  expect(text(events)).toBe('Jawaban utama');
  expect(events.filter(event => event.type === 'done')).toEqual([{ type: 'done', status: 'success' }]);
  expect(events.at(-1)).toEqual({ type: 'done', status: 'success' });

  for (const step of later) step();
  await Bun.sleep(5);
  expect(backgroundSteps.at(-1)).toEqual(expect.objectContaining({ key: 'subagent:sub-1', state: 'done', background: true }));
  expect(backgroundSteps.filter(step => step.type === 'step' && step.state === 'done')).toHaveLength(1);
});

test('a background prompt after an Auto turn is denied instead of left waiting', async () => {
  const fake = createFakePlatform({ delay: 0 });
  const written: Array<Record<string, unknown>> = [];
  const box: { output: ((chunk: string) => void) | null } = { output: null };
  fake.proc.spawn = () => mockProcessHandle({
    onOutput(type, fn) { if (type === 'stdout') box.output = fn; },
    async write(data) {
      const line = JSON.parse(data) as { type?: string; message: { content: string } };
      written.push(line);
      if (line.type !== 'user') return;
      for (const record of [
        { type: 'system', subtype: 'init', session_id: 'idle-session' },
        replay(line.message.content),
        { type: 'result', subtype: 'success', result: 'Selesai' },
      ]) box.output?.(`${JSON.stringify(record)}\n`);
    },
  });
  await collect(claude.run(fake, {
    cwd: '/test', prompt: 'Mulai', permission: 'edit', keepAlive: true, warmIdleMs: 50, onApproval: () => false,
  }));
  must(box.output, 'stdout listener')(`${JSON.stringify({ type: 'control_request', request_id: 'late',
    request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'x' } } })}\n`);
  await Bun.sleep(0);
  expect(written.at(-1)).toMatchObject({
    type: 'control_response', response: { request_id: 'late', response: { behavior: 'deny' } },
  });
});
