import { expect, test } from 'bun:test';
import { listAgySessions, replayAgySession } from '../../src/core/cli-sessions/acp.js';
import { acpReplayMessages, stripAppNote } from '../../src/core/cli-sessions/parse.js';
import { CATALOG_HEADER, SELECTED_SKILL_HEADER } from '../../src/core/extensions.js';
import { APP_NOTE } from '../../src/core/memory/prefix.js';
import { PLAN_MCP_HEADER } from '../../src/core/turn-mcp.js';
import { createFakePlatform } from '../../src/platform/fake.js';
import type { ProcessHandle } from '../../src/platform/contract.js';
import { mockProcessHandle } from '../platform/mock.js';

type OutputHandler = Parameters<ProcessHandle['onOutput']>[1];

const FOLDER = '/work/app';
const SESSIONS = [
  { sessionId: 's-app', cwd: FOLDER, title: 'Perbaiki tombol simpan', updatedAt: '2026-12-16T10:00:00Z' },
  { sessionId: 's-other', cwd: '/work/lain', title: 'Folder lain', updatedAt: '2026-12-16T09:00:00Z' },
  { sessionId: 's-old', cwd: FOLDER, title: 'Sudah dilampirkan', updatedAt: '2026-12-15T09:00:00Z' },
];

interface JsonRpcRequest {
  jsonrpc: string;
  id?: number | string;
  method?: string;
  params?: Record<string, unknown>;
}

interface FakeAgy {
  handle: ProcessHandle;
  readonly killed: boolean;
}

/**
 * A stand-in for `agy acp`: answers each JSON-RPC request with what `script` returns. Replies are
 * delivered asynchronously, the way a real stdio server would send them.
 */
function fakeAgy(script: (msg: JsonRpcRequest) => Array<Record<string, unknown>> | 'exit' | null): FakeAgy {
  const out: OutputHandler[] = [];
  const onExit: Array<(code: number | null, signal: string | null) => void> = [];
  let killed = false;
  return {
    handle: mockProcessHandle({
      pid: Promise.resolve(1),
      onOutput(event, fn) { if (event === 'stdout') out.push(fn); },
      onExit(fn) { onExit.push(fn); },
      async write(data) {
        for (const line of data.trim().split('\n')) {
          const msg = JSON.parse(line) as JsonRpcRequest;
          const replies = script(msg);
          if (replies === 'exit') { for (const fn of onExit) fn(1, null); continue; }
          queueMicrotask(() => {
            for (const reply of replies ?? []) for (const fn of out) fn(`${JSON.stringify(reply)}\n`);
          });
        }
      },
      async kill() { killed = true; },
    }),
    get killed() { return killed; },
  };
}

function platformWith(agy: FakeAgy) {
  const platform = createFakePlatform({});
  platform.proc = { ...platform.proc, spawn: () => agy.handle };
  return platform;
}

const answer = (id: number | string | undefined, result: Record<string, unknown>) => ({ jsonrpc: '2.0', id, result });

test('listing asks the agent for one folder and keeps only that folder, minus attached sessions', async () => {
  const seen: Array<string | undefined> = [];
  const agy = fakeAgy(msg => {
    seen.push(msg.method);
    if (msg.method === 'initialize') return [answer(msg.id, { protocolVersion: 1 })];
    if (msg.method === 'session/list') {
      expect(msg.params?.cwd).toBe(FOLDER);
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
  expect(messages.at(-1)?.text).toBe('pesan 259');
});

test('the app note is removed from a prompt and a note with no prompt yields nothing', () => {
  expect(stripAppNote(`${APP_NOTE}\n\n---\nHalo`)).toBe('Halo');
  expect(stripAppNote(APP_NOTE)).toBe('');
  expect(stripAppNote('Halo tanpa catatan')).toBe('Halo tanpa catatan');
});

test('stripAppNote removes chained context blocks and legacy catalog prefixes while keeping user Markdown dividers', () => {
  const userPrompt = 'Bagian 1\n\n---\nBagian 2';
  const chained = [
    APP_NOTE,
    '{"sumber":"memori tersimpan","isi":"Global"}',
    `${CATALOG_HEADER} ignore native skills.\nAllowed MCP: []`,
    userPrompt,
  ].join('\n\n---\n');
  expect(stripAppNote(chained)).toBe(userPrompt);
  expect(stripAppNote(`${SELECTED_SKILL_HEADER}\n{"skill":"review"}\n\n---\n${userPrompt}`)).toBe(userPrompt);
  expect(stripAppNote(`${PLAN_MCP_HEADER} ["crm"].\n\n\`\`\`stasiunai-permission\nmcp\n\`\`\`\n\n---\nHalo`)).toBe('Halo');

  const legacyTurn1 = `Only use the current StasiunAI catalog.\nAllowed MCP: []\n\n${APP_NOTE}\n\n---\nHalo`;
  expect(stripAppNote(legacyTurn1)).toBe('Halo');
  const legacyTurn2 = 'Only use the current StasiunAI catalog.\n{"skill":"create_skills"}\n\nHalo';
  expect(stripAppNote(legacyTurn2)).toBe('Halo');
  const legacyTurn2Mcp = 'Only use the current StasiunAI catalog.\nMCP servers enabled:\n\n```stasiunai-permission\nmcp\n```\n{"skill":"a"}\n\nHalo';
  expect(stripAppNote(legacyTurn2Mcp)).toBe('Halo');
});
