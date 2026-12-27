import { expect, test } from 'bun:test';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { MAX_BINARY_VERSION_BYTES } from '../../src/core/artifact-binary.js';
import { createWorkspaceFiles } from '../../src/core/workspace-files.js';
import { createNodePlatform } from '../../src/platform/node.js';
import { openStore } from '../../src/core/store/repo.js';
import { withStoreDir } from '../store/fixture.js';
import { mockExecResult, must } from '../platform/mock.js';

test('reported artifacts get distinct snapshots, restore after restart and follow their project', () => withStoreDir(async home => {
  const platform = createNodePlatform();
  platform.fs.home = async () => home;
  const dir = `${home}/.stasiunai`;
  const repo = await openStore(platform, { dir });
  const cwd = `${home}/project`;
  const project = must(await repo.createProject({ name: 'Demo', path: cwd }), 'project');
  const chat = must(await repo.createConversation({ projectId: project.id }), 'conversation');
  await mkdir(`${cwd}/a`, { recursive: true });
  await mkdir(`${cwd}/b`);
  const first = `${cwd}/a/hasil.md`;
  const second = `${cwd}/b/hasil.md`;
  await writeFile(first, 'A');
  await writeFile(second, 'B');
  const conv = { ...chat, cwd, messages: [{ role: 'assistant', text: `Artefak: ${first}\nArtefak: ${second}` }] };
  const service = createWorkspaceFiles(platform, repo);
  await service.capture(conv);
  await service.capture(conv);
  await writeFile(first, 'A2');
  await service.capture(conv);

  const relocated = `${home}/relocated`;
  await rename(cwd, relocated);
  await repo.updateProject(project.id, { path: relocated });
  const reopened = await openStore(platform, { dir });
  const rows = await createWorkspaceFiles(platform, reopened).list(chat.id, home);
  expect(rows).toHaveLength(3);
  const snapshotPaths = rows.map(row => must(row.snapshotPath, 'snapshotPath'));
  expect(new Set(snapshotPaths).size).toBe(3);
  expect(rows.map(row => row.path).sort()).toEqual([
    `${relocated}/a/hasil.md`, `${relocated}/a/hasil.md`, `${relocated}/b/hasil.md`,
  ]);
  const contents = await Promise.all(snapshotPaths.map(path => readFile(path, 'utf8')));
  expect(contents.sort()).toEqual(['A', 'A2', 'B']);

  await reopened.deleteConversation(chat.id);
  expect(await createWorkspaceFiles(platform, reopened).retryCleanup()).toBe(0);
  expect(await readFile(`${relocated}/a/hasil.md`, 'utf8')).toBe('A2');
  expect(await Promise.all(snapshotPaths.map(path => platform.fs.exists(path)))).toEqual([false, false, false]);
}));

test('chat deletion keeps shared uploads, clears chat metadata, and retries failed cleanup', () => withStoreDir(async home => {
  const platform = createNodePlatform();
  platform.fs.home = async () => home;
  const dir = `${home}/.stasiunai`;
  const repo = await openStore(platform, { dir });
  const first = must(await repo.createConversation({}), 'first conversation');
  const second = must(await repo.createConversation({}), 'second conversation');
  const folder = `${dir}/uploads/${crypto.randomUUID()}`;
  const path = `${folder}/lampiran.md`;
  await mkdir(folder, { recursive: true });
  await writeFile(path, 'Lampiran uji');
  await repo.insertTurn({ conversationId: first.id, prompt: `Lampiran: ${path}`, agent: 'claude', files: [path] });
  await repo.addMessage({ conversationId: second.id, role: 'user', text: `Lampiran: ${path}` });
  await repo.setSetting(`memorySnapshot:${first.id}`, 'Memori lama');
  await repo.setSetting('theme', 'dark');
  const workspace = createWorkspaceFiles(platform, repo);
  await workspace.beforeDelete(first.id);
  await repo.deleteConversation(first.id);
  expect(await workspace.retryCleanup()).toBe(0);
  expect(await platform.fs.exists(path)).toBe(true);
  expect(await repo.getSetting(`memorySnapshot:${first.id}`)).toBeNull();
  expect(await repo.getSetting('theme')).toBe('dark');

  await workspace.beforeDelete(second.id);
  await repo.deleteConversation(second.id);
  const run = platform.proc.run;
  platform.proc.run = (command, ...args) => command === '/bin/rm'
    ? Promise.resolve(mockExecResult({ code: 1 })) : run(command, ...args);
  expect(await workspace.retryCleanup()).toBe(1);
  expect(await repo.listWorkspaceCleanup()).toEqual([{ path }]);
  platform.proc.run = run;
  const reopened = await openStore(platform, { dir });
  expect(await createWorkspaceFiles(platform, reopened).retryCleanup()).toBe(0);
  expect(await platform.fs.exists(path)).toBe(false);
  expect(await repo.listWorkspaceCleanup()).toEqual([]);
}));

test('binary artifacts keep one copy per content and skip oversized files and uploads', () => withStoreDir(async home => {
  const platform = createNodePlatform();
  platform.fs.home = async () => home;
  const repo = await openStore(platform, { dir: `${home}/.stasiunai` });
  const chat = must(await repo.createConversation({}), 'conversation');
  const cwd = `${home}/work`;
  const uploads = `${home}/.stasiunai/uploads/${crypto.randomUUID()}`;
  await mkdir(cwd);
  await mkdir(uploads, { recursive: true });
  const image = `${cwd}/logo.png`;
  const huge = `${cwd}/besar.pdf`;
  const upload = `${uploads}/foto.png`;
  await writeFile(image, 'satu');
  await writeFile(huge, new Uint8Array(MAX_BINARY_VERSION_BYTES + 1));
  await writeFile(upload, 'unggahan');
  const conv = { ...chat, cwd, messages: [
    { role: 'user', text: `Lampiran: ${upload}` },
    { role: 'assistant', text: `Artefak: ${image}\nArtefak: ${huge}` },
  ] };
  const service = createWorkspaceFiles(platform, repo);
  await service.capture(conv);
  await service.capture(conv);
  await writeFile(image, 'dua');
  await service.capture(conv);

  const rows = await service.list(chat.id, home);
  const copies = rows.filter(row => row.path === image).map(row => must(row.snapshotPath, 'snapshotPath'));
  expect(await Promise.all(copies.map(path => readFile(path, 'utf8')))).toEqual(['satu', 'dua']);
  expect(rows.filter(row => row.path === huge).map(row => row.snapshotPath)).toEqual([null]);
  expect(rows.filter(row => row.path === upload).map(row => row.snapshotPath)).toEqual([null]);
  const folder = `${home}/.stasiunai/artifacts/${chat.id}`;
  expect((await platform.fs.list(folder)).map(entry => entry.name).sort()).toEqual(copies.map(path => path.split('/').pop()!).sort());
}));
