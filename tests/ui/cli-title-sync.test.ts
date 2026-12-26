import { expect, test } from 'bun:test';
import { syncCliSessionTitle } from '../../src/ui/turns.js';
import { createFakePlatform } from '../../src/platform/fake.js';
import type { Conversation, Store } from '../../src/ui/state.js';
import { conversationFixture, partial } from './partial-fixtures.js';

type SyncOptions = Parameters<typeof syncCliSessionTitle>[2];

const SID = '01a0193f-34ff-7e92-b55f-9953782ac9a9';

// Let the background loop run to completion; the sleep stub resolves immediately.
const flush = () => new Promise(resolve => setTimeout(resolve, 20));

function harness({ files = {}, conv = {} }: { files?: Record<string, string>; conv?: Partial<Conversation> } = {}) {
  const renames: Array<{ id: string; title: string }> = [];
  const store = partial<Store>({ notify() {} });
  const chats = partial<NonNullable<SyncOptions['chats']>>({
    rename: async (id: string, title: string) => { renames.push({ id, title }); return null; },
  });
  const conversation = conversationFixture({
    id: 'conv-1', persisted: true, title: 'Percakapan baru', customTitle: false, ...conv,
  });
  const platform = createFakePlatform({ files });
  const run = (extra: Partial<SyncOptions> = {}) => syncCliSessionTitle(store, platform, {
    conv: conversation, chats, agent: 'codex', sessionId: SID, delaysMs: [0, 0],
    sleep: async () => {}, ...extra,
  });
  return { run, renames, conversation };
}

test('adopts the CLI session title and persists it', async () => {
  const { run, renames, conversation } = harness({
    files: { '~/.codex/session_index.jsonl': `${JSON.stringify({ id: SID, thread_name: 'Ringkas kode' })}\n` },
  });
  run();
  await flush();
  expect(renames).toEqual([{ id: 'conv-1', title: 'Ringkas kode' }]);
  expect(conversation.title).toBe('Ringkas kode');
});

test('a manual rename is never overwritten by the CLI title', async () => {
  const { run, renames, conversation } = harness({
    files: { '~/.codex/session_index.jsonl': `${JSON.stringify({ id: SID, thread_name: 'Ringkas kode' })}\n` },
    conv: { customTitle: true, title: 'Judul saya' },
  });
  run();
  await flush();
  expect(renames).toEqual([]);
  expect(conversation.title).toBe('Judul saya');
});

test('an augmented CLI prompt cannot replace the title from the original user request', async () => {
  const { run, renames, conversation } = harness({
    files: { '~/.codex/session_index.jsonl': `${JSON.stringify({ id: SID, thread_name: 'Follow StasiunAI agent rules' })}\n` },
    conv: { title: 'Perbaiki judul chat' },
  });
  run({ hasAppContext: true });
  await flush();
  expect(renames).toEqual([]);
  expect(conversation.title).toBe('Perbaiki judul chat');
});

test('keeps the local title when the CLI has not written one', async () => {
  const { run, renames, conversation } = harness({});
  run();
  await flush();
  expect(renames).toEqual([]);
  expect(conversation.title).toBe('Percakapan baru');
});

test('does nothing for chats that are not stored yet', async () => {
  const { run, renames } = harness({
    files: { '~/.codex/session_index.jsonl': `${JSON.stringify({ id: SID, thread_name: 'Ringkas kode' })}\n` },
    conv: { persisted: false },
  });
  run();
  await flush();
  expect(renames).toEqual([]);
});
