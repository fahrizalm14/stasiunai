import { expect, test } from 'bun:test';
import { listAgySessions, replayAgySession } from '../../src/core/cli-sessions/acp.js';
import { acpReplayMessages, stripAppNote } from '../../src/core/cli-sessions/parse.js';
import { APP_NOTE } from '../../src/core/memory/prefix.js';
import { createFakePlatform } from '../../src/platform/fake.js';

const FOLDER = '/work/app';
const SESSIONS = [
  { sessionId: 's-app', cwd: FOLDER, title: 'Perbaiki tombol simpan', updatedAt: '2026-12-16T10:00:00Z' },
  { sessionId: 's-other', cwd: '/work/lain', title: 'Folder lain', updatedAt: '2026-12-16T09:00:00Z' },
  { sessionId: 's-old', cwd: FOLDER, title: 'Sudah dilampirkan', updatedAt: '2026-12-15T09:00:00Z' },
];

/**
 * A stand-in for `agy acp`: answers each JSON-RPC request with what `script` returns. Replies are
 * delivered asynchronously, the way a real stdio server would send them.
 * @param {(msg: any) => any[] | null} script
 */
function fakeAgy(script) {
  const out = [];
  const onExit = [];
  let killed = false;
  return {
    handle: {
      pid: Promise.resolve(1),
      onOutput(event, fn) { if (event === 'stdout') out.push(fn); },
      onExit(fn) { onExit.push(fn); },
      onError() {},
      async write(data) {
        for (const line of data.trim().split('\n')) {
          const msg = JSON.parse(line);
          const replies = script(msg);
          if (replies === 'exit') { for (const fn of onExit) fn(1, null); continue; }
          queueMicrotask(() => {
            for (const reply of replies ?? []) for (const fn of out) fn(`${JSON.stringify(reply)}\n`);
          });
        }
      },
      async end() {},
      async kill() { killed = true; },
    },
    get killed() { return killed; },
  };
}

function platformWith(agy) {
  const platform = createFakePlatform({});
  platform.proc = { ...platform.proc, spawn: () => agy.handle };
  return platform;
}

const answer = (id, result) => ({ jsonrpc: '2.0', id, result });

test('listing asks the agent for one folder and keeps only that folder, minus attached sessions', async () => {
  const seen = [];
  const agy = fakeAgy(msg => {
    seen.push(msg.method);
    if (msg.method === 'initialize') return [answer(msg.id, { protocolVersion: 1 })];
    if (msg.method === 'session/list') {
      expect(msg.params.cwd).toBe(FOLDER);
      return [answer(msg.id, { sessions: SESSIONS })];
    }
    return null;
  });
  const items = await listAgySessions(platformWith(agy), { folder: FOLDER, limit: 10, exclude: new Set(['s-old']) });
  expect(items.map(item => item.id)).toEqual(['s-app']);
  expect(items[0]).toMatchObject({ agent: 'agy', title: 'Perbaiki tombol simpan', cwd: FOLDER });
  expect(items[0].updatedAt).toBe(Date.parse('2026-12-16T10:00:00Z'));
  expect(seen).toEqual(['initialize', 'session/list']);
  expect(agy.killed).toBe(true);
});

test('an agent error is reported, and the process is still closed', async () => {
  const agy = fakeAgy(msg => (msg.method === 'initialize'
    ? [answer(msg.id, {})]
    : [{ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'Authentication required' } }]));
  await expect(listAgySessions(platformWith(agy), { folder: FOLDER, limit: 5, exclude: new Set() }))
    .rejects.toThrow('Authentication required');
  expect(agy.killed).toBe(true);
});

test('a process that exits before answering fails the request instead of hanging', async () => {
  const agy = fakeAgy(() => 'exit');
  await expect(listAgySessions(platformWith(agy), { folder: FOLDER, limit: 5, exclude: new Set() }))
    .rejects.toThrow('berhenti sebelum menjawab');
});

test('replay builds the conversation from session/load updates and skips thoughts and tool calls', async () => {
  const agy = fakeAgy(msg => {
    if (msg.method === 'initialize') return [answer(msg.id, {})];
    if (msg.method === 'session/load') {
      return [
        { jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's-app', update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: `${APP_NOTE}\n\n---\nPerbaiki tombol` } } } },
        { jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's-app', update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'berpikir' } } } },
        { jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's-app', update: { sessionUpdate: 'agent_message_chunk', messageId: 'step-1', content: { type: 'text', text: 'Sudah ' } } } },
        { jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's-app', update: { sessionUpdate: 'agent_message_chunk', messageId: 'step-1', content: { type: 'text', text: 'diperbaiki.' } } } },
        answer(msg.id, { sessionId: 's-app' }),
      ];
    }
    return null;
  });
  const messages = await replayAgySession(platformWith(agy), { id: 's-app', cwd: FOLDER });
  expect(messages).toEqual([
    { role: 'user', text: 'Perbaiki tombol' },
    { role: 'assistant', text: 'Sudah diperbaiki.' },
  ]);
});

test('replay keeps only the newest messages of a long session', () => {
  const updates = Array.from({ length: 260 }, (_, index) => ({
    sessionUpdate: 'user_message_chunk', content: { type: 'text', text: `pesan ${index}` },
  }));
  const messages = acpReplayMessages(updates);
  expect(messages).toHaveLength(200);
  expect(messages.at(-1).text).toBe('pesan 259');
});

test('the app note is removed from a prompt and a note with no prompt yields nothing', () => {
  expect(stripAppNote(`${APP_NOTE}\n\n---\nHalo`)).toBe('Halo');
  expect(stripAppNote(APP_NOTE)).toBe('');
  expect(stripAppNote('Halo tanpa catatan')).toBe('Halo tanpa catatan');
});
