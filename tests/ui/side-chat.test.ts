import { expect, test } from 'bun:test';
import { createFakePlatform } from '../../src/platform/fake.js';
import { createSideChats } from '../../src/ui/side-chat.js';

/**
 * A scripted Claude process. Each stdin line the CLI receives is recorded; `onWrite` decides what it prints.
 * @param {any} fake
 * @param {(io: any, line: any) => void} onWrite
 */
function scriptedClaude(fake, onWrite) {
  const io = { spawns: [], written: [], listeners: [], exits: [] };
  io.emit = record => io.listeners.forEach(fn => fn(`${JSON.stringify(record)}\n`));
  fake.proc.spawn = (cmd, args) => {
    io.spawns.push({ cmd, args });
    return {
      onOutput(type, fn) { if (type === 'stdout') io.listeners.push(fn); },
      onExit(fn) { io.exits.push(fn); }, onError() {},
      async write(data) {
        const line = JSON.parse(data);
        io.written.push(line);
        onWrite(io, line);
      },
      // Closing stdin ends the process, as the real CLI does after its result.
      async end() { queueMicrotask(() => io.exits.forEach(fn => fn(0, null))); },
      async kill() { io.exits.forEach(fn => fn(null, 'SIGINT')); },
    };
  };
  return io;
}

function makeConv(overrides = {}) {
  return {
    id: 'chat-1', activeAgent: 'claude', activeModel: '', activeEffort: 'medium', running: false,
    cwd: '/test', sessions: { claude: 'parent-1' }, ...overrides,
  };
}

function makeEnv(conv) {
  const notices = [];
  const store = {
    state: { modelsByAgent: { claude: [], codex: [], agy: [] } },
    notify() {},
    getActiveConversation: () => conv,
  };
  const fake = createFakePlatform({ delay: 0 });
  const side = createSideChats({ store, getPlatform: () => fake, notify: (message, options) => notices.push({ message, tone: options?.tone }) });
  return { fake, side, notices };
}

async function until(check, label = 'condition') {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > 2000) throw new Error(`Timed out waiting for ${label}`);
    await Bun.sleep(2);
  }
}

test('side chat answers from a Claude fork and never changes the parent session', async () => {
  const conv = makeConv();
  const { fake, side } = makeEnv(conv);
  const io = scriptedClaude(fake, (state, line) => {
    state.emit({ type: 'system', subtype: 'init', session_id: 'fork-session' });
    state.emit({ type: 'result', subtype: 'success', result: 'Jawab', session_id: 'fork-session' });
  });
  const parentBefore = JSON.stringify(conv.sessions);

  expect(side.handles('/btw apa itu?')).toBe(true);
  expect(side.ask(conv, '/btw apa itu?')).toBe(true);
  await until(() => side.get(conv.id)?.busy === false && side.get(conv.id).messages.length === 2, 'side answer');

  const [spawn] = io.spawns;
  expect(spawn.args).toEqual(expect.arrayContaining(['--resume', 'parent-1', '--fork-session', '--no-session-persistence']));
  expect(io.written[0].message.content).toContain('Pertanyaan: apa itu?');
  expect(JSON.stringify(conv.sessions)).toBe(parentBefore);
  expect(conv.sessions.claude).toBe('parent-1');

  const [question, answer] = side.get(conv.id).messages;
  expect(question).toMatchObject({ role: 'user', text: 'apa itu?' });
  expect(answer).toMatchObject({ role: 'assistant', text: 'Jawab', state: 'done' });
});

test('a second side question sends the earlier side answer as background, not as a new session', async () => {
  const conv = makeConv();
  const { fake, side } = makeEnv(conv);
  const io = scriptedClaude(fake, (state, line) => {
    const text = line.message.content.includes('Pertanyaan: kedua') ? 'Dua' : 'Satu';
    state.emit({ type: 'result', subtype: 'success', result: text, session_id: 'fork' });
  });
  side.ask(conv, '/btw pertama');
  await until(() => side.get(conv.id)?.busy === false, 'first answer');
  side.ask(conv, '/btw kedua');
  await until(() => side.get(conv.id)?.busy === false && side.get(conv.id).messages.length === 4, 'second answer');

  const second = io.written[1].message.content;
  expect(second).toContain('Riwayat side chat sebelumnya');
  expect(second).toContain('Jawaban side chat: Satu');
  expect(io.spawns[1].args).toContain('--fork-session');
  expect(conv.sessions.claude).toBe('parent-1');
});

test('only one side question runs at a time', async () => {
  const conv = makeConv();
  const { fake, side, notices } = makeEnv(conv);
  // This process never answers, so the first question stays busy.
  scriptedClaude(fake, () => {});
  side.ask(conv, '/btw satu');
  expect(side.ask(conv, '/btw dua')).toBe(true);
  expect(notices.at(-1)).toEqual({ message: expect.stringContaining('masih menjawab'), tone: 'warning' });
  expect(side.get(conv.id).messages).toHaveLength(2);
  side.close(conv.id);
  expect(side.get(conv.id)).toBeNull();
});

test('Codex uses an ephemeral read-only session and leaves the parent unchanged', async () => {
  const conv = makeConv({ activeAgent: 'codex', sessions: { codex: 'thread-9' }, messages: [
    { role: 'user', text: 'Konteks utama' }, { role: 'assistant', text: 'Jawaban utama' },
  ] });
  const { fake, side } = makeEnv(conv);
  const spawned = [];
  fake.proc.spawn = (cmd, args) => {
    spawned.push({ cmd, args });
    let output, exit;
    return {
      onOutput(type, fn) { if (type === 'stdout') output = fn; },
      onExit(fn) { exit = fn; queueMicrotask(() => {
        output(JSON.stringify({ type: 'thread.started', thread_id: 'side-thread' }) + '\n');
        output(JSON.stringify({ type: 'item.completed', item: { id: 'a', type: 'agent_message', text: 'Jawaban' } }) + '\n');
        output(JSON.stringify({ type: 'turn.completed' }) + '\n');
        exit(0, null);
      }); },
      onError() {}, async end() {}, async kill() {},
    };
  };
  expect(side.ask(conv, '/btw apa?')).toBe(true);
  await until(() => side.get(conv.id)?.busy === false, 'Codex answer');
  const args = spawned[0].args;
  expect(args).toContain('--ephemeral');
  expect(args).toContain('read-only');
  expect(args).not.toContain('thread-9');
  expect(args.at(-1)).toContain('Konteks utama');
  expect(args.at(-1)).toContain('data latar belakang');
  expect(conv.sessions.codex).toBe('thread-9');
  expect(side.get(conv.id).messages.at(-1)).toMatchObject({ agent: 'codex', text: 'Jawaban', state: 'done' });
});

test('a side question runs at once even while the chat\'s Claude turn is still running', async () => {
  const conv = makeConv({ running: true });
  const { fake, side, notices } = makeEnv(conv);
  const io = scriptedClaude(fake, (state) => {
    state.emit({ type: 'result', subtype: 'success', result: 'Saat giliran jalan', session_id: 'fork' });
  });
  expect(side.ask(conv, '/btw sekarang')).toBe(true);
  expect(notices).toHaveLength(0);
  await until(() => side.get(conv.id)?.busy === false && side.get(conv.id).messages.at(-1).state === 'done', 'running-turn answer');
  expect(io.spawns).toHaveLength(1);
  expect(side.get(conv.id).messages.at(-1).text).toBe('Saat giliran jalan');
  expect(conv.sessions.claude).toBe('parent-1');
});

test('a side question asks for a first message in the chat', () => {
  const fresh = makeConv({ sessions: {} });
  const { side, notices } = makeEnv(fresh);
  expect(side.ask(fresh, '/btw belum')).toBe(true);
  expect(notices[0].message).toMatch(/Kirim satu pesan/);
});

test('attachments with /btw are refused so the composer keeps them', () => {
  const conv = makeConv();
  const { side, notices } = makeEnv(conv);
  expect(side.ask(conv, '/btw dengan file', true)).toBe(false);
  expect(notices[0].message).toMatch(/lampiran/);
});

test('/btw with no question asks the user to write one', () => {
  const conv = makeConv();
  const { side, notices } = makeEnv(conv);
  expect(side.ask(conv, '/btw')).toBe(true);
  expect(notices[0].message).toMatch(/Tulis pertanyaan/);
});
