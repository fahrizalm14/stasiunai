import { expect, test } from 'bun:test';
import { openStore } from '../../src/core/store/repo.js';
import { createSqlite } from '../../src/core/store/sqlite.js';
import { createNodePlatform } from '../../src/platform/node.js';
import { must } from '../platform/mock.js';
import { withStoreDir } from './fixture.js';

const platform = createNodePlatform();

/** Open the store and a raw connection to the same database file, for writing damaged or old-shaped rows. */
async function openWithRawDb(dir: string) {
  const store = await openStore(platform, { dir });
  const db = createSqlite(platform, `${dir}/stasiunai.db`);
  return { store, db };
}

test('old or partly written message columns open with safe defaults', () => withStoreDir(async dir => {
  const { store, db } = await openWithRawDb(dir);
  const chat = must(await store.createConversation({ title: 'Data lama' }), 'chat');
  const message = must(await store.addMessage({ conversationId: chat.id, role: 'assistant', text: 'Jawaban lama' }), 'message');

  await db.write('UPDATE messages SET steps_json = NULL, usage_json = NULL, meta_json = NULL WHERE id = :id;', { id: message.id });
  const [nulled] = await store.listMessages(chat.id);
  expect(nulled.text).toBe('Jawaban lama');
  expect(nulled.steps).toEqual([]);
  expect(nulled.usage).toBeNull();
  expect(nulled.meta).toBeUndefined();
}));

test('unreadable JSON in message columns reads as missing instead of throwing', () => withStoreDir(async dir => {
  const { store, db } = await openWithRawDb(dir);
  const chat = must(await store.createConversation({ title: 'JSON rusak' }), 'chat');
  const message = must(await store.addMessage({ conversationId: chat.id, role: 'assistant', text: 'Tetap terbuka' }), 'message');

  await db.write(
    'UPDATE messages SET steps_json = :steps, usage_json = :usage, meta_json = :meta WHERE id = :id;',
    { id: message.id, steps: '{rusak', usage: 'bukan json', meta: '[1,2]' },
  );
  const [loaded] = await store.listMessages(chat.id);
  expect(loaded.text).toBe('Tetap terbuka');
  expect(loaded.steps).toEqual([]);
  expect(loaded.usage).toBeNull();
  expect(loaded.meta).toBeUndefined();
}));

test('step lists keep object entries only and ignore non-array shapes', () => withStoreDir(async dir => {
  const { store, db } = await openWithRawDb(dir);
  const chat = must(await store.createConversation({ title: 'Langkah campur' }), 'chat');
  const message = must(await store.addMessage({ conversationId: chat.id, role: 'assistant', text: 'Langkah' }), 'message');

  await db.write('UPDATE messages SET steps_json = :steps WHERE id = :id;', {
    id: message.id,
    steps: JSON.stringify([1, null, 'teks', { kind: 'command', state: 'done', detail: 'ok' }, ['bersarang']]),
  });
  const [mixed] = await store.listMessages(chat.id);
  expect(mixed.steps as unknown[]).toEqual([{ kind: 'command', state: 'done', detail: 'ok' }]);

  await db.write('UPDATE messages SET steps_json = :steps WHERE id = :id;', {
    id: message.id,
    steps: JSON.stringify({ kind: 'command' }),
  });
  const [notList] = await store.listMessages(chat.id);
  expect(notList.steps).toEqual([]);
}));

test('a damaged settings value reads as the caller fallback and valid values are untouched', () => withStoreDir(async dir => {
  const { store, db } = await openWithRawDb(dir);
  await store.setSetting('pilihan', { mode: 'ringkas', limit: 3 });
  expect(await store.getSetting('pilihan', 'cadangan')).toEqual({ mode: 'ringkas', limit: 3 });

  await db.write('UPDATE settings SET value_json = :json WHERE key = :key;', { key: 'pilihan', json: '{tidak tertutup' });
  expect(await store.getSetting('pilihan', 'cadangan')).toBe('cadangan');
  expect(await store.getSetting('tidak-ada')).toBeNull();

  await store.setSetting('pilihan', 'baru');
  expect(await store.getSetting('pilihan')).toBe('baru');
}));

test('settings can hold any JSON shape the app writes, including numbers, booleans, and arrays', () => withStoreDir(async dir => {
  const { store } = await openWithRawDb(dir);
  for (const value of [0, false, '', [], ['a', 1], { nested: { ok: true } }]) {
    await store.setSetting('nilai', value);
    expect(await store.getSetting('nilai', 'cadangan')).toEqual(value);
  }
}));
