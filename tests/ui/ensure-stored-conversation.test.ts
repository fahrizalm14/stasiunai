import { expect, test } from 'bun:test';
import { ensureStoredConversation } from '../../src/ui/turns.js';

function harness(conv) {
  const created = [];
  const store = { state: { conversations: [], activeConversationId: conv.id }, notify() {} };
  const chats = {
    create: async input => { created.push(input); return { id: 'stored-1' }; },
  };
  return { store, chats, created };
}

const draft = (overrides = {}) => ({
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
