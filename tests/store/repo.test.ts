import { expect, test } from 'bun:test';
import { migrations } from '../../src/core/store/migrate.js';
import init001 from '../../src/core/store/migrations/001_init.js';
import { lookupPullRequest } from '../../src/core/pull-requests.js';
import { parseGitHubLink } from '../../src/core/github-links.js';
import { openStore } from '../../src/core/store/repo.js';
import { createSqlite } from '../../src/core/store/sqlite.js';
import type { RecordedStep } from '../../src/core/types.js';
import { createNodePlatform } from '../../src/platform/node.js';
import { mockExecResult, mockPlatform, must } from '../platform/mock.js';
import { withStoreDir } from './fixture.js';

const platform = createNodePlatform();

test('migrates a new directory once, enables WAL and foreign keys, and reopens history', () => withStoreDir(async root => {
  const dir = `${root}/nested/data`;
  const [store] = await Promise.all([openStore(platform, { dir }), openStore(platform, { dir })]);
  const project = must(await store.createProject({ name: 'StasiunAI', path: '/projects/stasiunai' }), 'project');
  const chat = must(await store.createConversation({ title: 'Migrasi', projectId: project.id }), 'chat');
  const message = must(await store.addMessage({ conversationId: chat.id, role: 'user', text: 'Riwayat disimpan' }), 'message');
  await store.setSetting('theme', 'gelap');

  const reopened = await openStore(platform, { dir });
  expect(await reopened.getProject(project.id)).toEqual(project);
  expect(await reopened.listMessages(chat.id)).toEqual([message]);
  expect(await reopened.getSetting('theme')).toBe('gelap');
  expect((await reopened.searchConversations('riwayat')).map(row => row.id)).toEqual([chat.id]);

  const db = createSqlite(platform, `${dir}/stasiunai.db`);
  expect(await db.query('SELECT version FROM schema_version ORDER BY version;')).toEqual([{ version: 1 }, { version: 2 }, { version: 3 }, { version: 4 }, { version: 5 }, { version: 6 }, { version: 7 }, { version: 8 }, { version: 9 }, { version: 10 }, { version: 11 }, { version: 12 }, { version: 13 }, { version: 14 }, { version: 15 }, { version: 16 }, { version: 17 }, { version: 18 }, { version: 19 }, { version: 20 }, { version: 21 }, { version: 22 }, { version: 23 }, { version: 24 }]);
  expect(await db.query('PRAGMA journal_mode;')).toEqual([{ journal_mode: 'wal' }]);
  expect(await db.query('PRAGMA foreign_keys;')).toEqual([{ foreign_keys: 1 }]);
  expect(await db.query('PRAGMA trusted_schema;')).toEqual([{ trusted_schema: 0 }]);
  expect(await db.query('PRAGMA foreign_key_check;')).toEqual([]);
  const tables = await db.query("SELECT name FROM sqlite_schema WHERE type = 'table';");
  expect(tables.map(row => row.name)).toEqual(expect.arrayContaining([
    'projects', 'conversations', 'agent_sessions', 'messages', 'settings', 'artifacts', 'messages_fts', 'conversations_fts',
  ]));
}));

test('reopens two PRs for their original chat, deduplicates links, and keeps metadata offline', () => withStoreDir(async dir => {
  const store = await openStore(platform, { dir });
  const chat = must(await store.createConversation({ title: 'A' }), 'chat A');
  const other = must(await store.createConversation({ title: 'B' }), 'chat B');
  const reply = must(await store.addMessage({ conversationId: chat.id, role: 'assistant' }), 'reply A');
  const merged = 'https://github.com/Example/Project/pull/4';
  const open = 'https://github.com/example/project/pull/5';
  await store.saveChatPullRequest(chat.id, merged, { title: 'Remove merged branch', state: 'merged', syncedAt: 42 });
  await store.saveChatPullRequest(chat.id, merged.toLowerCase());
  const step: RecordedStep = { id: 'create-pr', kind: 'command', state: 'done', title: 'gh', detail: '',
    info: { op: 'command', createdPullRequest: open } };
  await store.saveTurnStepChanges(reply.id, { 0: step, 1: { ...step, id: 'failed', state: 'error',
    info: { op: 'command', createdPullRequest: 'https://github.com/example/project/pull/6' } } });
  await store.saveTurnStepChanges(reply.id, { 0: step });
  let offline = false;
  const gh = mockPlatform({ proc: { async run(_cmd, args) {
    expect(args.slice(0, 4)).toEqual(['gh', 'pr', 'view', '5']);
    expect(args[args.indexOf('--repo') + 1]).toBe('github.com/example/project');
    return offline ? mockExecResult({ code: 1, stderr: 'offline' })
      : mockExecResult({ stdout: JSON.stringify({ number: 5, title: 'Open PR', state: 'OPEN', isDraft: false, url: open }) });
  } } });
  const ref = must(parseGitHubLink(open, 'pull'), 'reference');
  await store.saveChatPullRequest(chat.id, open, await lookupPullRequest(gh, ref));
  const reopened = await openStore(platform, { dir });
  offline = true;
  await expect(lookupPullRequest(gh, ref)).rejects.toThrow('Gagal membaca status pull request.');
  expect(await reopened.listChatPullRequests(chat.id)).toEqual([
    expect.objectContaining({ number: 5, title: 'Open PR', state: 'open' }),
    expect.objectContaining({ number: 4, title: 'Remove merged branch', state: 'merged', syncedAt: 42 }),
  ]);
  expect(await reopened.listChatPullRequests(other.id)).toEqual([]);
  // A PR first found in chat output learns its repo later, without losing synced details.
  await store.saveChatPullRequest(chat.id, merged, { originPath: '/w/web' });
  await store.saveChatPullRequest(chat.id, merged, { originPath: '/w/lain' });
  const db = createSqlite(platform, `${dir}/stasiunai.db`);
  const rows = await db.query(
    'SELECT title, state, folder_origin_path AS origin FROM conversation_pull_requests WHERE number = 4');
  expect(rows).toEqual([{ title: 'Remove merged branch', state: 'merged', origin: '/w/web' }]);
}));

test('rolls back schema changes and the version record when a migration fails', () => withStoreDir(async dir => {
  const broken = migrations.map(item => item.version === 1
    ? { ...item, sql: `${item.sql}\nINSERT INTO missing_table VALUES (1);` }
    : item);
  await expect(openStore(platform, { dir, migrations: broken })).rejects.toThrow('no such table: missing_table');
  const db = createSqlite(platform, `${dir}/stasiunai.db`);
  expect(await db.query('SELECT version FROM schema_version;')).toEqual([]);
  expect(await db.query("SELECT name FROM sqlite_schema WHERE name = 'projects';")).toEqual([]);
  const store = await openStore(platform, { dir });
  expect(await store.listProjects()).toEqual([]);
  expect(await db.query('SELECT version FROM schema_version ORDER BY version;')).toEqual([{ version: 1 }, { version: 2 }, { version: 3 }, { version: 4 }, { version: 5 }, { version: 6 }, { version: 7 }, { version: 8 }, { version: 9 }, { version: 10 }, { version: 11 }, { version: 12 }, { version: 13 }, { version: 14 }, { version: 15 }, { version: 16 }, { version: 17 }, { version: 18 }, { version: 19 }, { version: 20 }, { version: 21 }, { version: 22 }, { version: 23 }, { version: 24 }]);
}));

test('upgrades a version 1 database and rebuilds its search index', () => withStoreDir(async dir => {
  const db = createSqlite(platform, `${dir}/stasiunai.db`);
  await db.write(`
    PRAGMA trusted_schema=ON;
    CREATE TABLE schema_version (version INTEGER PRIMARY KEY);
    INSERT INTO schema_version VALUES (1);
    ${init001}
    INSERT INTO conversations (id, title, created_at, updated_at) VALUES ('legacy', 'Perjalanan', 1, 1);
    INSERT INTO messages (id, conversation_id, role, text, created_at)
    VALUES ('old', 'legacy', 'user', 'Berkemah', 1);`);

  const store = await openStore(platform, { dir });
  expect((await store.searchConversations('perjalanan berkemah')).map(row => row.id)).toEqual(['legacy']);
  expect(await store.getMessage('old')).toMatchObject({ text: 'Berkemah', usage: null, steps: [] });
  await store.updateMessage('old', { text: 'Berlayar' });
  expect(await store.searchConversations('berkemah')).toEqual([]);
  expect((await store.searchConversations('berlayar')).map(row => row.id)).toEqual(['legacy']);
  expect(await db.query("SELECT name FROM sqlite_schema WHERE type = 'trigger' AND name NOT LIKE 'chat_folders_%';")).toEqual([]);
}));

test('creates, lists, edits and deletes projects while keeping linked chats', () => withStoreDir(async dir => {
  const store = await openStore(platform, { dir });
  const project = must(await store.createProject({
    id: 'repo-1', name: 'Zebra', path: "/project/ada 'kutip'", remote: true,
    defaultAgent: 'codex', defaultModel: 'gpt-6', defaultEffort: 'high', permission: 'edit', createdAt: 10,
  }), 'project');
  const second = must(await store.createProject({ name: 'Alpha', path: '/project/alpha' }), 'second');
  expect(project).toEqual({
    internalPath: `${await platform.fs.home()}/.stasiunai/projects/repo-1`, legacyExtensionRoot: null,
    id: 'repo-1', name: 'Zebra', path: "/project/ada 'kutip'", remote: true, pinned: false, archived: false,
    defaultAgent: 'codex', defaultModel: 'gpt-6', defaultEffort: 'high', permission: 'edit',
    worktreePolicy: 'ask', worktreeCarryChanges: false, setupCommand: null,
    createdAt: 10, updatedAt: 10,
  });
  expect(await store.getProject(project.id)).toEqual(project);
  expect(await store.listProjects()).toEqual([second, project]);
  const updated = must(await store.updateProject(project.id, { name: 'Beta', remote: false, defaultModel: null }), 'updated');
  expect(updated).toEqual({ ...project, name: 'Beta', remote: false, defaultModel: null, updatedAt: updated.updatedAt });
  expect(updated.updatedAt).toBeGreaterThan(10);
  const chat = must(await store.createConversation({ projectId: project.id }), 'chat');
  expect(await store.deleteProject(project.id)).toBe(true);
  expect(await store.getProject(project.id)).toBeNull();
  expect(await store.updateProject(project.id, { name: 'Missing' })).toBeNull();
  expect(await store.deleteProject(project.id)).toBe(false);
  expect(await store.getConversation(chat.id)).toEqual({ ...chat, projectId: null });
}));

test('lists conversations by activity and filters project and archived state', () => withStoreDir(async dir => {
  const store = await openStore(platform, { dir });
  const project = must(await store.createProject({ name: 'Alpha', path: '/alpha' }), 'project');
  const older = must(await store.createConversation({ projectId: project.id, title: 'Awal', createdAt: 10 }), 'older');
  const newer = must(await store.createConversation({ title: 'Berikutnya', createdAt: 20 }), 'newer');
  expect(await store.listConversations()).toEqual([newer, older]);
  expect(await store.listConversations({ projectId: project.id })).toEqual([older]);
  expect(await store.listConversations({ projectId: null })).toEqual([newer]);

  const pinned = must(await store.updateConversation(older.id, { title: 'Judul baru', pinned: true }), 'pinned');
  expect(pinned).toEqual({ ...older, title: 'Judul baru', pinned: true, updatedAt: pinned.updatedAt });
  expect(await store.listConversations()).toEqual([pinned, newer]);
  const archived = must(await store.updateConversation(older.id, { archived: true }), 'archived');
  expect(await store.listConversations()).toEqual([newer]);
  expect(await store.listConversations({ archived: true })).toEqual([archived]);
  expect(await store.listConversations({ archived: null })).toEqual([archived, newer]);
  expect(await store.updateConversation(older.id, { archived: false, pinned: false, projectId: null }))
    .toMatchObject({ archived: false, pinned: false, projectId: null });
  expect(await store.deleteConversation(older.id)).toBe(true);
  expect(await store.getConversation(older.id)).toBeNull();
  expect(await store.deleteConversation(older.id)).toBe(false);
}));

test('keeps FTS synchronized with titles, edited messages and deleted chats', () => withStoreDir(async dir => {
  const store = await openStore(platform, { dir });
  const chat = must(await store.createConversation({ title: 'Kebun Café' }), 'chat');
  expect((await store.searchConversations('cafe')).map(row => row.id)).toEqual([chat.id]);
  const message = must(await store.addMessage({ conversationId: chat.id, role: 'assistant', text: 'Pohon durian' }), 'message');
  const second = must(await store.addMessage({ conversationId: chat.id, role: 'user', text: 'Bibit durian' }), 'second');
  expect((await store.searchConversations('kebun durian')).map(row => row.id)).toEqual([chat.id]);
  expect((await store.searchConversations('pohon\u0000bibit')).map(row => row.id)).toEqual([chat.id]);
  expect(await store.searchConversations('\u0000')).toEqual([]);
  expect(await store.searchConversations('" OR (')).toEqual([]);
  expect(await store.searchConversations('  ')).toEqual([]);

  await store.updateConversation(chat.id, { title: 'Pasar' });
  await store.updateMessage(message.id, { text: 'Panen mangga' });
  expect(await store.searchConversations('kebun')).toEqual([]);
  expect(await store.searchConversations('pohon')).toEqual([]);
  expect((await store.searchConversations('pasar mangga')).map(row => row.id)).toEqual([chat.id]);
  expect(await store.deleteMessage(second.id)).toBe(true);
  expect(await store.searchConversations('durian')).toEqual([]);

  await store.updateConversation(chat.id, { archived: true });
  expect(await store.searchConversations('pasar')).toEqual([]);
  expect((await store.searchConversations('pasar', { archived: null })).map(row => row.id)).toEqual([chat.id]);
  await store.deleteConversation(chat.id);
  expect(await store.listMessages(chat.id)).toEqual([]);
  expect(await store.searchConversations('pasar', { archived: null })).toEqual([]);
  const db = createSqlite(platform, `${dir}/stasiunai.db`);
  expect(await db.query('SELECT * FROM messages_fts;')).toEqual([]);
  expect(await db.query('SELECT * FROM conversations_fts;')).toEqual([]);
}));

test('lists an empty or small chat and breaks timestamp ties by insertion order', () => withStoreDir(async dir => {
  const store = await openStore(platform, { dir });
  const chat = must(await store.createConversation(), 'chat');
  expect(await store.listMessages(chat.id)).toEqual([]);
  const first = must(await store.addMessage({ id: 'z', conversationId: chat.id, role: 'user', createdAt: 2 }), 'first');
  const second = must(await store.addMessage({ id: 'a', conversationId: chat.id, role: 'assistant', createdAt: 2 }), 'second');
  expect(await store.listMessages(chat.id)).toEqual([first, second]);
}));

test('stores messages in chronological order and persists final streaming content', () => withStoreDir(async dir => {
  const store = await openStore(platform, { dir });
  const chat = must(await store.createConversation({ createdAt: 1 }), 'chat');
  const reply = must(await store.addMessage({ conversationId: chat.id, role: 'assistant', status: 'streaming', createdAt: 3 }), 'reply');
  const prompt = must(await store.addMessage({ conversationId: chat.id, role: 'user', text: 'Halo', createdAt: 2 }), 'prompt');
  expect(await store.getMessage(reply.id)).toMatchObject({ text: '', status: 'streaming', steps: [], usage: null });
  expect(await store.listMessages(chat.id)).toEqual([prompt, reply]);
  expect(must(await store.getConversation(chat.id), 'chat').updatedAt).toBe(3);

  const patch = {
    text: 'Jawaban\u0000 lengkap 😺\nDengan dua baris.',
    steps: [{ kind: 'tool', title: "Membaca 'file'", state: 'done' }] as unknown as RecordedStep[],
    usage: { inputTokens: 15, outputTokens: 28 },
    status: 'done',
  };
  const updated = must(await store.updateMessage(reply.id, patch), 'updated');
  expect(updated).toEqual({ ...reply, ...patch });
  expect(must(await store.getConversation(chat.id), 'chat').updatedAt).toBeGreaterThan(3);
  const reopened = await openStore(platform, { dir });
  expect(await reopened.listMessages(chat.id)).toEqual([prompt, updated]);
  expect(await reopened.updateMessage(reply.id, { usage: null, steps: null })).toEqual({
    ...updated, usage: null, steps: [],
  });
  const db = createSqlite(platform, `${dir}/stasiunai.db`);
  expect(await db.query('SELECT usage_json FROM messages WHERE id = :id;', { id: reply.id })).toEqual([{ usage_json: null }]);
  expect(await db.query('SELECT * FROM message_steps;')).toEqual([]);
  expect(await reopened.deleteMessage(reply.id)).toBe(true);
  expect(await reopened.getMessage(reply.id)).toBeNull();
  expect(await reopened.deleteMessage(reply.id)).toBe(false);
}));

test('resumes A after A→B→A and associates messages with the right conversation and session', () => withStoreDir(async dir => {
  const store = await openStore(platform, { dir });
  const chat = must(await store.createConversation({ createdAt: 1 }), 'chat');
  const other = must(await store.createConversation({ createdAt: 2 }), 'other');
  const a = must(await store.saveAgentSession({
    conversationId: chat.id, agent: 'claude', sessionId: 'session-a', model: 'sonnet', startedAt: 10,
  }), 'session a');
  const b = must(await store.saveAgentSession({
    conversationId: chat.id, agent: 'codex', sessionId: 'session-b', model: 'gpt-6', startedAt: 20, remote: true,
  }), 'session b');
  const reopened = await openStore(platform, { dir });
  expect(await reopened.getLastAgentSession(chat.id, 'claude')).toEqual(a);
  expect(await reopened.getLastAgentSession(chat.id, 'codex')).toEqual(b);
  expect(await reopened.getLastAgentSession(other.id, 'claude')).toBeNull();

  const resumed = await reopened.saveAgentSession({ conversationId: chat.id, agent: 'claude', sessionId: a.sessionId });
  expect(resumed).toEqual(a);
  const completed = await reopened.saveAgentSession({
    conversationId: chat.id, agent: 'claude', sessionId: a.sessionId, effort: 'high', endedAt: 30,
  });
  expect(completed).toEqual({ ...a, effort: 'high', endedAt: 30 });
  const latest = await reopened.saveAgentSession({
    conversationId: chat.id, agent: 'claude', sessionId: 'session-a-new', startedAt: 40,
  });
  expect(await reopened.getLastAgentSession(chat.id, 'claude')).toEqual(latest);

  await expect(reopened.addMessage({
    conversationId: other.id, agentSessionId: a.id, role: 'assistant', createdAt: 3,
  })).rejects.toThrow('FOREIGN KEY constraint failed');
  expect(must(await reopened.getConversation(other.id), 'other').updatedAt).toBe(2);
  const message = must(await reopened.addMessage({
    conversationId: chat.id, agentSessionId: a.id, role: 'assistant', text: 'Melanjutkan sesi A',
  }), 'message');
  expect(message.agentSessionId).toBe(a.id);
  expect(await reopened.deleteConversation(chat.id)).toBe(true);
  expect(await reopened.getMessage(message.id)).toBeNull();
  expect(await reopened.getLastAgentSession(chat.id, 'claude')).toBeNull();
}));

test('stores and overwrites typed JSON settings', () => withStoreDir(async dir => {
  const store = await openStore(platform, { dir });
  const key = "preferensi'\neditor;😺";
  expect(await store.getSetting(key, 'default')).toBe('default');
  const value = { theme: 'gelap', model: '001', values: ['é\n', 1, false, null] };
  await store.setSetting(key, value);
  expect(await store.getSetting(key)).toEqual(value);
  await store.setSetting(key, false);
  expect(await store.getSetting(key)).toBe(false);
  await store.setSetting(key, null);
  expect(await store.getSetting(key, 'default')).toBeNull();
}));

test('compaction migration removes orphaned packets and retires sessions with live pending packets', () => withStoreDir(async dir => {
  const old = await openStore(platform, { dir, migrations: migrations.filter(item => item.version < 8) });
  // Build the chat with SQL: the store's own queries already expect columns added after version 7.
  const chat = { id: crypto.randomUUID() };
  await createSqlite(platform, `${dir}/stasiunai.db`).write(
    "INSERT INTO conversations (id, title, auto_title, pinned, archived, created_at, updated_at) VALUES (:id, 'Percakapan baru', 1, 0, 0, 1, 1);",
    { id: chat.id });
  const key = `compactContext:${chat.id}:codex`;
  await old.saveAgentSession({ conversationId: chat.id, agent: 'codex', sessionId: 'old' });
  await old.setSetting(key, { summary: 'Active packet', pending: true });
  await old.setSetting('compactContext:deleted-chat:agy', { summary: 'Orphaned packet', pending: false });
  const upgraded = await openStore(platform, { dir });
  expect(await upgraded.getSetting('compactContext:deleted-chat:agy')).toBeNull();
  expect(await upgraded.getSetting(key)).toMatchObject({ pending: true });
  expect(await upgraded.listLatestAgentSessions(chat.id)).toEqual([]);
}));

test('stores a per-chat permission override that survives reopening and clears back to the default', () => withStoreDir(async dir => {
  const store = await openStore(platform, { dir });
  const chat = must(await store.createConversation({ title: 'Izin' }), 'chat');
  expect(must(await store.getConversation(chat.id), 'chat').permission).toBeNull();

  await store.updateConversation(chat.id, { permission: 'read-only' });
  const reopened = await openStore(platform, { dir });
  expect(must(await reopened.getConversation(chat.id), 'chat').permission).toBe('read-only');

  await reopened.updateConversation(chat.id, { permission: null });
  expect(must(await reopened.getConversation(chat.id), 'chat').permission).toBeNull();
}));
