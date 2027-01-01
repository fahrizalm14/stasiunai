import { expect, test } from 'bun:test';
import { mkdir, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { createNodePlatform } from '../../src/platform/node.js';
import { openStore } from '../../src/core/store/repo.js';
import { withStoreDir } from './fixture.js';

const local = { cwd: '/tmp/x', permission: 'ask', remote: false };

test('moveChat changes project, scope and sessions together while the chat itself stays', () => withStoreDir(async dir => {
  const repo = await openStore(createNodePlatform(), { dir });
  const root = await realpath(dir);
  const [shared, extraPath, otherPath, free] = ['shared', 'extra', 'other', 'free'].map(name => join(root, name));
  await Promise.all([shared, extraPath, otherPath, free].map(path => mkdir(path)));
  const a = (await repo.createProject({ name: 'A', path: shared }))!;
  const b = (await repo.createProject({ name: 'B', path: shared }))!;
  const extra = (await repo.addProjectFolder(b.id, extraPath))!;
  const other = (await repo.addProjectFolder(a.id, otherPath))!;
  const chat = (await repo.createConversation({ projectId: a.id, title: 'Fitur cuti', pinned: true }))!;
  await repo.addMessage({ conversationId: chat.id, role: 'user', text: 'Halo' });
  await repo.saveAgentSession({ conversationId: chat.id, agent: 'claude', sessionId: 's1' });
  const paths = async () => (await repo.getEffectiveChatLocations(chat.id)).map(item => item.workingPath);

  // Refused moves leave everything as it was.
  await expect(repo.moveChat(chat.id, { ...local, projectId: 'hilang' })).rejects.toThrow('Proyek tujuan tidak ditemukan');
  await expect(repo.moveChat(chat.id, { ...local, projectId: a.id })).rejects.toThrow('sudah berada');
  await expect(repo.moveChat(chat.id, { ...local, projectId: b.id, folderIds: [other] })).rejects.toThrow('Folder tujuan');
  await expect(repo.moveChat(chat.id, { ...local, projectId: null })).rejects.toThrow('Pilih folder');
  expect(await repo.getConversation(chat.id)).toMatchObject({ projectId: a.id, pinned: true });
  expect(await repo.listLatestAgentSessions(chat.id)).toHaveLength(1);

  // The same path still ends the session: it was started with the old project's settings.
  await repo.moveChat(chat.id, { ...local, projectId: b.id, folderIds: [extra] });
  expect(await paths()).toEqual([extraPath]);
  expect(await repo.listLatestAgentSessions(chat.id)).toEqual([]);

  await repo.moveChat(chat.id, { ...local, projectId: null, folderPath: free });
  expect(await repo.getConversation(chat.id)).toMatchObject({ projectId: null, folderPath: free });
  expect(await paths()).toEqual([free]);

  await repo.moveChat(chat.id, { ...local, projectId: a.id });
  expect(await repo.getConversation(chat.id)).toMatchObject({ id: chat.id, projectId: a.id, title: 'Fitur cuti', pinned: true });
  expect(await paths()).toEqual([shared]);
  expect((await repo.listMessages(chat.id)).map(message => message.text)).toEqual(['Halo']);
}), 30_000);

test('moveChat refuses a chat bound to a worktree', () => withStoreDir(async dir => {
  const repo = await openStore(createNodePlatform(), { dir });
  const a = (await repo.createProject({ name: 'A', path: '/p/a' }))!;
  const b = (await repo.createProject({ name: 'B', path: '/p/b' }))!;
  const chat = (await repo.createConversation({ projectId: a.id, title: 'WT' }))!;
  await repo.updateConversation(chat.id, { worktreePath: '/wt/a', worktreeBase: 'main', worktreeRepo: '/p/a' });
  await expect(repo.moveChat(chat.id, { ...local, projectId: b.id })).rejects.toThrow('worktree');
  expect(await repo.getConversation(chat.id)).toMatchObject({ projectId: a.id, worktreePath: '/wt/a' });
}), 20_000);

test('moveChat waits for queued work and retargets finished turns', () => withStoreDir(async dir => {
  const repo = await openStore(createNodePlatform(), { dir });
  const a = (await repo.createProject({ name: 'A', path: '/p/a' }))!;
  const b = (await repo.createProject({ name: 'B', path: '/p/b' }))!;
  const chat = (await repo.createConversation({ projectId: a.id, title: 'Antre' }))!;
  const { item } = await repo.enqueueTurn({
    conversationId: chat.id, prompt: 'kerja', agent: 'claude', permission: 'edit', cwd: '/p/a',
  } as Parameters<typeof repo.enqueueTurn>[0]);
  const target = { projectId: b.id, cwd: '/p/b', permission: 'read-only', remote: false };
  await expect(repo.moveChat(chat.id, target)).rejects.toThrow('Tunggu tugas chat ini selesai');
  expect((await repo.getConversation(chat.id))?.projectId).toBe(a.id);

  await repo.cancelQueued(item.id);
  await repo.moveChat(chat.id, target);
  expect((await repo.getConversation(chat.id))?.projectId).toBe(b.id);
}), 20_000);
