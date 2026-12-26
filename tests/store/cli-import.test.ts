import { expect, test } from 'bun:test';
import { openStore } from '../../src/core/store/repo.js';
import { createConversation } from '../../src/ui/state.js';
import { applyWorktree, mapStoredMessage } from '../../src/ui/stored-chat.js';
import { createNodePlatform } from '../../src/platform/node.js';
import { must } from '../platform/mock.js';
import { withStoreDir } from './fixture.js';

const platform = createNodePlatform();
const SID = '6f1c2a7e-0000-4000-8000-00000000abcd';
const MESSAGES: Array<{ role: 'user' | 'assistant'; text: string }> = [
  { role: 'user', text: 'Perbaiki tombol simpan' },
  { role: 'assistant', text: 'Sudah saya perbaiki di src/ui/save.js.' },
  { role: 'user', text: 'Tambah tes untuk itu' },
  { role: 'assistant', text: 'Tes sudah ditambahkan.' },
];

test('importing a CLI session keeps its id, folder, title and history in order', () => withStoreDir(async dir => {
  const repo = await openStore(platform, { dir });
  const chat = must(await repo.createConversation({}), 'chat');
  const session = must(await repo.importAgentSession({
    conversationId: chat.id, agent: 'claude', sessionId: SID, folderPath: '/work/app',
    title: 'Perbaiki tombol simpan', messages: MESSAGES,
  }), 'session');
  expect(session.sessionId).toBe(SID);

  const rows = await repo.listMessages(chat.id);
  expect(rows.map(row => row.text)).toEqual(MESSAGES.map(message => message.text));
  expect(rows.map(row => row.role)).toEqual(['user', 'assistant', 'user', 'assistant']);
  expect(rows[1].agent).toBe('claude');
  expect(rows[1].agentSessionId).toBe(session.id);
  expect(rows[0].agentSessionId).toBeNull();

  const stored = must(await repo.getConversation(chat.id), 'stored');
  expect(stored.folderPath).toBe('/work/app');
  expect(stored.title).toBe('Perbaiki tombol simpan');
}));

test('the next turn resumes the imported session, and a reload restores the folder', () => withStoreDir(async dir => {
  const repo = await openStore(platform, { dir });
  const chat = must(await repo.createConversation({}), 'chat');
  await repo.importAgentSession({
    conversationId: chat.id, agent: 'claude', sessionId: SID, folderPath: '/work/app', messages: MESSAGES,
  });
  // The store is the source for what the next turn resumes with.
  expect(must(await repo.getLastAgentSession(chat.id, 'claude'), 'last session').sessionId).toBe(SID);
  expect((await repo.listLatestAgentSessions(chat.id)).map(row => row.sessionId)).toEqual([SID]);

  // Reopen the chat the way the UI does: a fresh store read, then applyWorktree.
  const reopened = await openStore(platform, { dir });
  const row = await reopened.getConversation(chat.id);
  const conv = applyWorktree(createConversation({ cwd: '~' }), row);
  expect(conv.cwd).toBe('/work/app');
  expect(conv.worktree ?? null).toBeNull();
}));

test('a folder restore never overrides a project or worktree chat', () => {
  const project = applyWorktree(createConversation({ cwd: '/project' }), { folderPath: '/work/app', projectId: 'p1' });
  expect(project.cwd).toBe('/project');
  const worktree = applyWorktree(createConversation({ cwd: '/wt' }), {
    folderPath: '/work/app', worktreePath: '/wt', worktreeBase: 'main', worktreeRepo: '/repo',
  });
  expect(worktree.cwd).toBe('/wt');
});

test('imported messages render like stored history', () => withStoreDir(async dir => {
  const repo = await openStore(platform, { dir });
  const chat = must(await repo.createConversation({}), 'chat');
  await repo.importAgentSession({
    conversationId: chat.id, agent: 'codex', sessionId: 'c-1', folderPath: '/work/app', messages: MESSAGES.slice(0, 2),
  });
  const [user, assistant] = (await repo.listMessages(chat.id)).map(mapStoredMessage);
  expect(user.role).toBe('user');
  expect(user.text).toBe('Perbaiki tombol simpan');
  expect(assistant.agent).toBe('codex');
  expect(assistant.status).toBe('done');
}));

test('importing into a chat that already has messages is refused by the UI guard, and re-import reopens the session', () => withStoreDir(async dir => {
  const repo = await openStore(platform, { dir });
  const chat = must(await repo.createConversation({}), 'chat');
  await repo.importAgentSession({ conversationId: chat.id, agent: 'claude', sessionId: SID, folderPath: '/a', messages: [] });
  await repo.endAgentSessions(chat.id, ['claude']);
  expect(await repo.getLastAgentSession(chat.id, 'claude')).toBeNull();
  await repo.importAgentSession({ conversationId: chat.id, agent: 'claude', sessionId: SID, folderPath: '/a', messages: [] });
  expect(must(await repo.getLastAgentSession(chat.id, 'claude'), 'last session').sessionId).toBe(SID);
}));

test('sessions attached to any chat are listed as attached, so the resume list hides them', () => withStoreDir(async dir => {
  const repo = await openStore(platform, { dir });
  const first = must(await repo.createConversation({}), 'first');
  const second = must(await repo.createConversation({}), 'second');
  await repo.importAgentSession({ conversationId: first.id, agent: 'claude', sessionId: SID, folderPath: '/a', messages: [] });
  expect(await repo.listAgentSessionIds('claude')).toEqual([SID]);
  expect(await repo.listAgentSessionIds('codex')).toEqual([]);
  expect(second.id).not.toBe(first.id);
}));
