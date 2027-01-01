import { expect, test } from 'bun:test';
import { migrate, migrations } from '../../src/core/store/migrate.js';
import { openStore } from '../../src/core/store/repo.js';
import { createSqlite } from '../../src/core/store/sqlite.js';
import type { RecordedStep } from '../../src/core/types.js';
import { createNodePlatform } from '../../src/platform/node.js';
import { must } from '../platform/mock.js';
import { withStoreDir } from './fixture.js';

const platform = createNodePlatform();

function step(id: string, detail = ''): RecordedStep {
  return { id, kind: 'command', state: 'done', title: id, detail };
}

async function openTurn(dir: string) {
  const store = await openStore(platform, { dir });
  const db = createSqlite(platform, `${dir}/stasiunai.db`);
  const chat = must(await store.createConversation({ title: 'Langkah' }), 'chat');
  const input = { conversationId: chat.id, agent: 'claude', prompt: 'Halo' };
  const turn = { ...input, ...await store.insertTurn(input) };
  const save = (steps: RecordedStep[], changes?: Record<number, RecordedStep>, text = 'Jawaban') =>
    store.saveTurn(turn, { text, steps, usage: null, status: 'streaming' }, null, changes);
  return { store, db, chat, id: turn.assistantMessageId, save };
}

test('moves the step arrays of an older database into rows and keeps damaged messages readable', () => withStoreDir(async dir => {
  const db = createSqlite(platform, `${dir}/stasiunai.db`);
  await migrate(db, migrations.filter(item => item.version <= 20));
  const steps = Array.from({ length: 12 }, (_, index) => step(`s${index}`, `baris\n"${index}"\u0000 😺`));
  const stored: Record<string, string | null> = {
    valid: JSON.stringify(steps), mixed: JSON.stringify([1, steps[0], null, ['x'], steps[1]]),
    empty: '[]', object: '{"kind":"command"}', broken: '{rusak', none: null,
  };
  await db.write("INSERT INTO conversations (id, title, created_at, updated_at) VALUES ('c', 'Lama', 1, 1);");
  for (const [id, json] of Object.entries(stored)) {
    await db.write(`INSERT INTO messages (id, conversation_id, role, text, steps_json, created_at)
      VALUES (:id, 'c', 'assistant', :id, :json, 1);`, { id, json });
  }

  const store = await openStore(platform, { dir });
  const messages = await store.listMessages('c');
  expect(messages.map(message => [message.id, message.text, message.steps])).toEqual([
    ['valid', 'valid', steps], ['mixed', 'mixed', [steps[0], steps[1]]],
    ['empty', 'empty', []], ['object', 'object', []], ['broken', 'broken', []], ['none', 'none', []],
  ]);
  expect((await db.query<{ name: string }>("SELECT name FROM pragma_table_info('messages');")).map(row => row.name)).not.toContain('steps_json');
  expect(await db.query("SELECT name FROM sqlite_schema WHERE name = 'move_message_steps';")).toEqual([]);
  expect(await db.query('PRAGMA foreign_key_check;')).toEqual([]);
}));

test('writes only changed positions, keeps their order, and replaces everything on a replay', () => withStoreDir(async dir => {
  const { store, db, id, save } = await openTurn(dir);
  const steps = Array.from({ length: 11 }, (_, index) => step(`s${index}`));
  await save(steps);
  // A rewrite of an untouched row would clear this marker.
  await db.write("UPDATE message_steps SET step_json = json_set(step_json, '$.marker', 1) WHERE position = 3;");
  await save(steps, { 2: step('s2', 'selesai'), 11: step('s11') });
  const merged = must(await store.getMessage(id), 'merged').steps;
  expect(merged.map(item => item.id)).toEqual(Array.from({ length: 12 }, (_, index) => `s${index}`));
  expect(merged[2].detail).toBe('selesai');
  expect(merged[3]).toHaveProperty('marker', 1);

  await save([step('ulang')]);
  expect(must(await store.getMessage(id), 'replayed').steps).toEqual([step('ulang')]);
}));

test('steps are removed with their message or chat, and late steps of a deleted message are ignored', () => withStoreDir(async dir => {
  const { store, db, chat, id, save } = await openTurn(dir);
  await save([step('a')]);
  const other = must(await store.addMessage({ conversationId: chat.id, role: 'assistant', steps: [step('b')] }), 'other');
  expect(other.steps).toEqual([step('b')]);
  const count = async () => (await db.query<{ n: number }>('SELECT count(*) AS n FROM message_steps;'))[0].n;

  expect(await store.deleteMessage(id)).toBe(true);
  await store.saveTurnStepChanges(id, { 0: step('terlambat') });
  await save([step('terlambat')]);
  expect(await count()).toBe(1);
  await store.deleteConversation(chat.id);
  expect(await count()).toBe(0);
}));
