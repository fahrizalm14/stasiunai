import { expect, test } from 'bun:test';
import { ensureStoredConversation } from '../../src/ui/turns.js';
import type { Conversation, Store } from '../../src/ui/state.js';
import { conversationFixture, partial } from './partial-fixtures.js';

type ChatRepo = Parameters<typeof ensureStoredConversation>[1];
type CreateInput = NonNullable<Parameters<ChatRepo['create']>[0]>;

function harness(conv: Conversation) {
  const created: CreateInput[] = [];
  const store = partial<Store>({ state: { conversations: [], activeConversationId: conv.id }, notify() {} });
  const chats = partial<ChatRepo>({
    create: async (input) => { if (input) created.push(input); return { id: 'stored-1' } as Awaited<ReturnType<ChatRepo['create']>>; },
  });
  return { store, chats, created };
}

const draft = (overrides: Partial<Conversation> = {}) => conversationFixture({
  id: 'draft-1', projectId: null, title: 'Percakapan baru', persisted: false, customTitle: false, ...overrides,
});

test('a placeholder draft is saved without a title so the first turn can name it', async () => {
  const conv = draft();
  const { store, chats, created } = harness(conv);
  await ensureStoredConversation(store, chats, conv);
  expect(created).toEqual([{ projectId: null }]);
  expect('title' in created[0]).toBe(false);
  expect(conv.id).toBe('stored-1');
  expect(conv.persisted).toBe(true);
});

test('a title the user set is saved as given', async () => {
  const conv = draft({ title: 'Judul saya', customTitle: true });
  const { store, chats, created } = harness(conv);
  await ensureStoredConversation(store, chats, conv);
  expect(created[0].title).toBe('Judul saya');
});

test('a title derived from the prompt is saved as given', async () => {
  const conv = draft({ title: 'Ringkas kode' });
  const { store, chats, created } = harness(conv);
  await ensureStoredConversation(store, chats, conv);
  expect(created[0].title).toBe('Ringkas kode');
});
