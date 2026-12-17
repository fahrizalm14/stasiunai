import { expect, test } from 'bun:test';
import { migrate, migrations } from '../../src/core/store/migrate.js';
import { createSqlite } from '../../src/core/store/sqlite.js';
import { createNodePlatform } from '../../src/platform/node.js';
import { withStoreDir } from './fixture.js';

const platform = createNodePlatform();

test('migration 014 accepts "ask" and keeps chats, messages and sessions with foreign keys on', () => withStoreDir(async dir => {
  const db = createSqlite(platform, `${dir}/permission ask.db`);
  await migrate(db, migrations.slice(0, 13));
  await db.write(`INSERT INTO projects (id, name, path, created_at, updated_at) VALUES ('p1', 'P', '/p', 1, 1);`);
  await db.write(`INSERT INTO conversations (id, project_id, title, created_at, updated_at, permission, folder_path)
    VALUES ('c1', 'p1', 'Chat', 1, 1, 'edit', '/out');`);
  await db.write(`INSERT INTO agent_sessions (id, conversation_id, agent, session_id, started_at) VALUES ('s1', 'c1', 'claude', 'sid', 1);`);
  await db.write(`INSERT INTO messages (id, conversation_id, agent_session_id, role, text, created_at) VALUES ('m1', 'c1', 's1', 'user', 'halo', 1);`);

  await migrate(db, migrations);

  expect(await db.query(`SELECT permission, folder_path FROM conversations WHERE id = 'c1';`))
    .toEqual([{ permission: 'edit', folder_path: '/out' }]);
  expect((await db.query(`SELECT COUNT(*) AS n FROM messages WHERE conversation_id = 'c1';`))[0].n).toBe(1);
  expect((await db.query(`SELECT COUNT(*) AS n FROM agent_sessions WHERE conversation_id = 'c1';`))[0].n).toBe(1);
  await db.write(`UPDATE conversations SET permission = 'ask' WHERE id = 'c1';`);
  await expect(db.write(`UPDATE conversations SET permission = 'bogus' WHERE id = 'c1';`)).rejects.toThrow();
  const indexes = await db.query(`SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'conversations' ORDER BY name;`);
  expect(indexes.map(row => row.name)).toEqual(expect.arrayContaining([
    'conversations_by_archive', 'conversations_by_project_archive', 'conversations_by_project', 'conversations_by_updated',
  ]));
  // A reopened database with foreign keys on still cascades deletes as before.
  await db.write(`DELETE FROM conversations WHERE id = 'c1';`);
  expect((await db.query(`SELECT COUNT(*) AS n FROM messages;`))[0].n).toBe(0);
}));
