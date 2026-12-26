import { expect, test } from 'bun:test';
import { openStore } from '../../src/core/store/repo.js';
import { createNodePlatform } from '../../src/platform/node.js';
import { must } from '../platform/mock.js';
import { withStoreDir } from './fixture.js';

const platform = createNodePlatform();
const BASE = 'a'.repeat(40);

test('a chat keeps the commit it started from across reopen, and older chats have none', () => withStoreDir(async dir => {
  const store = await openStore(platform, { dir });
  const started = must(await store.createConversation({ title: 'Dengan base', gitBaseHead: BASE }), 'started');
  const older = must(await store.createConversation({ title: 'Tanpa base' }), 'older');
  expect(started.gitBaseHead).toBe(BASE);
  expect(older.gitBaseHead).toBeNull();

  const reopened = await openStore(platform, { dir });
  expect(must(await reopened.getConversation(started.id), 'started').gitBaseHead).toBe(BASE);
  expect(must(await reopened.getConversation(older.id), 'older').gitBaseHead).toBeNull();
}));

test('the base commit can be saved after the chat already exists', () => withStoreDir(async dir => {
  const store = await openStore(platform, { dir });
  const chat = must(await store.createConversation({ title: 'Draf' }), 'chat');
  const updated = must(await store.updateConversation(chat.id, { gitBaseHead: BASE }), 'updated');
  expect(updated.gitBaseHead).toBe(BASE);
  expect(must(await store.getConversation(chat.id), 'chat').gitBaseHead).toBe(BASE);
}));
