import { expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import { approveCleanup, previewCleanup, pruneApprovedVersions } from '../../src/core/artifact-retention.js';
import { diskUsage, measureStorage } from '../../src/core/storage-usage.js';
import { openStore } from '../../src/core/store/repo.js';
import { createWorkspaceFiles } from '../../src/core/workspace-files.js';
import { createNodePlatform } from '../../src/platform/node.js';
import { withStoreDir } from '../store/fixture.js';
import { must } from '../platform/mock.js';

async function setup(home: string) {
  const platform = createNodePlatform();
  platform.fs.home = async () => home;
  const dir = `${home}/.stasiunai`;
  const repo = await openStore(platform, { dir });
  const chat = must(await repo.createConversation({}), 'chat');
  const other = must(await repo.createConversation({}), 'other chat');
  const folder = `${dir}/artifacts/${chat.id}`;
  await mkdir(folder, { recursive: true });
  const paths: string[] = [];
  for (let version = 1; version <= 24; version++) {
    const path = `${folder}/${version}.md`;
    await writeFile(path, `versi ${version}`);
    await repo.addArtifactVersion({ conversationId: chat.id, key: 'k', path: '/proyek/a.md', kind: 'markdown', projectId: null, snapshotPath: path, digest: String(version) });
    paths.push(path);
  }
  return { platform, repo, chat, other, paths, workspace: createWorkspaceFiles(platform, repo) };
}

const existing = async (platform: ReturnType<typeof createNodePlatform>, paths: string[]) =>
  (await Promise.all(paths.map(async (path, index) => await platform.fs.exists(path) ? index + 1 : 0))).filter(Boolean);

test('nothing is pruned before approval; cleanup keeps the first, the newest 20 and referenced files', () => withStoreDir(async home => {
  const { platform, repo, chat, other, paths, workspace } = await setup(home);
  // Version 2 is mentioned by another chat, version 3 belongs to another chat's files.
  await repo.addMessage({ conversationId: other.id, role: 'assistant', text: `lihat ${paths[1]} ya` });
  await repo.addConversationFile(other.id, must(paths[2], 'path'));

  expect(await pruneApprovedVersions(repo, chat.id)).toBe(0);
  const preview = await previewCleanup(platform, repo);
  expect(preview).toMatchObject({ versions: 3, files: 1 });
  expect(preview.bytes).toBeGreaterThan(0);
  expect(await repo.listArtifactVersions(chat.id)).toHaveLength(24);

  expect(await approveCleanup(repo)).toBe(3);
  expect(await workspace.retryCleanup()).toBe(0);
  expect((await repo.listArtifactVersions(chat.id)).map(row => row.version)).toEqual([1, ...Array.from({ length: 20 }, (_, i) => i + 5)]);
  expect(await existing(platform, paths)).toEqual([1, 2, 3, ...Array.from({ length: 20 }, (_, i) => i + 5)]);
  expect((await previewCleanup(platform, repo)).versions).toBe(0);

  // After approval, later versions are limited per chat without asking again.
  await repo.addArtifactVersion({ conversationId: chat.id, key: 'k', path: '/proyek/a.md', kind: 'markdown', projectId: null, snapshotPath: null, digest: 'baru' });
  expect(await pruneApprovedVersions(repo, chat.id)).toBe(1);
  expect(await repo.listArtifactVersions(chat.id)).toHaveLength(21);
}));

test('storage use is reported per type', () => withStoreDir(async home => {
  const { platform } = await setup(home);
  const usage = new Map((await measureStorage(platform)).map(row => [row.kind, row.bytes]));
  expect(usage.get('database')).toBeGreaterThan(0);
  expect(usage.get('artifacts')).toBeGreaterThan(0);
  expect(usage.get('uploads')).toBe(0);
  expect(usage.get('worktrees')).toBe(0);
  expect(usage.get('backups')).toBe(0);
}));

test('backup usage includes backup and recovery directories without deleting them', () => withStoreDir(async home => {
  const { platform } = await setup(home);
  const data = `${home}/.stasiunai`;
  const names = ['backup', 'backups', 'backup-old', 'recovery-test'];
  for (const name of names) {
    await mkdir(`${data}/${name}`);
    await writeFile(`${data}/${name}/copy.db`, 'backup');
  }
  await writeFile(`${data}/stasiunai.before-tauri.db`, 'backup');
  const usage = new Map((await measureStorage(platform)).map(row => [row.kind, row.bytes]));
  const expected = await diskUsage(platform, [...names.map(name => `${data}/${name}`), `${data}/stasiunai.before-tauri.db`]);
  expect(expected).toBeGreaterThan(0);
  expect(usage.get('backups')).toBe(expected);
  for (const name of names) expect(await platform.fs.exists(`${data}/${name}/copy.db`)).toBe(true);
  expect(await platform.fs.exists(`${data}/stasiunai.before-tauri.db`)).toBe(true);
}));
