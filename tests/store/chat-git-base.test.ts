import { expect, test } from 'bun:test';
import { openStore } from '../../src/core/store/repo.js';
import { createNodePlatform } from '../../src/platform/node.js';
import { withStoreDir } from './fixture.js';

const platform = createNodePlatform();
const BASE = 'a'.repeat(40);

test('a chat keeps the commit it started from across reopen, and older chats have none', () => withStoreDir(async dir => {
  const store = await openStore(platform, { dir });
  const started = await store.createConversation({ title: 'Dengan base', gitBaseHead: BASE });
  const older = await store.createConversation({ title: 'Tanpa base' });
  expect(started.gitBaseHead).toBe(BASE);
  expect(older.gitBaseHead).toBeNull();

  const reopened = await openStore(platform, { dir });
  expect((await reopened.getConversation(started.id)).gitBaseHead).toBe(BASE);
  expect((await reopened.getConversation(older.id)).gitBaseHead).toBeNull();
}));

test('the base commit can be saved after the chat already exists', () => withStoreDir(async dir => {
  const store = await openStore(platform, { dir });
  const chat = await store.createConversation({ title: 'Draf' });
  const updated = await store.updateConversation(chat.id, { gitBaseHead: BASE });
  expect(updated.gitBaseHead).toBe(BASE);
  expect((await store.getConversation(chat.id)).gitBaseHead).toBe(BASE);
}));
