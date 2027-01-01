import { expect, test } from 'bun:test';
import { rename, symlink } from 'node:fs/promises';
import { ensureProjectStorage } from '../../src/core/project-storage.js';
import { createProjectService, DEFAULTS_SETTING } from '../../src/core/projects.js';
import { openStore } from '../../src/core/store/repo.js';
import { createNodePlatform } from '../../src/platform/node.js';
import { withStoreDir } from '../store/fixture.js';
import { must } from '../platform/mock.js';

function platformWithHome(dir: string) {
  const platform = createNodePlatform();
  return { ...platform, fs: { ...platform.fs, home: async () => dir } };
}

test('validates project folders, layers defaults, and archives projects with their links intact', () => withStoreDir(async dir => {
  const platform = platformWithHome(dir);
  const store = await openStore(platform, { dir });
  const projects = createProjectService(platform, store);
  expect(await projects.resolveDefaults()).toEqual({
    agent: 'claude', model: undefined, effort: 'medium', permission: 'edit', cwd: '~',
  });
  const global = { agent: 'codex', model: 'gpt-6', effort: 'high', permission: 'edit', cwd: '~' } as const;
  await store.setSetting(DEFAULTS_SETTING, global);
  expect(await projects.resolveDefaults()).toEqual(global);
  expect(await projects.resolveDefaults('missing')).toEqual(global);
  await expect(projects.create({ name: 'Hilang', path: `${dir}/missing` })).rejects.toThrow('Folder proyek');
  await expect(projects.create({ name: 'Berkas', path: `${dir}/stasiunai.db` })).rejects.toThrow('Folder proyek');

  const project = must(await projects.create({ name: 'Tim', path: dir, defaultEffort: 'low', permission: 'read-only' }), 'project');
  expect(project.worktreePolicy).toBe('ask');
  expect(project.worktreeCarryChanges).toBe(false);
  expect(project.setupCommand).toBeNull();
  // Intentionally invalid runtime values to verify validation.
  await expect(projects.update(project.id, { worktreePolicy: 'always' as unknown as 'ask' })).rejects.toThrow('Kebijakan worktree');
  await expect(projects.update(project.id, { worktreeCarryChanges: 'ya' as unknown as boolean })).rejects.toThrow('Opsi membawa');
  await expect(projects.update(project.id, { setupCommand: 'bun "install' })).rejects.toThrow('Perintah setup');
  await expect(projects.update(project.id, { setupCommand: 'echo a\nb' })).rejects.toThrow('Perintah setup');
  await projects.update(project.id, {
    worktreePolicy: 'auto', worktreeCarryChanges: true, setupCommand: null,
  });
  expect((await projects.update(project.id, { setupCommand: 'bun install' }))?.setupCommand).toBe('bun install');
  const auto = await projects.update(project.id, { setupCommand: 'bun install' });
  expect(auto).toMatchObject({ worktreePolicy: 'auto', worktreeCarryChanges: true, setupCommand: 'bun install' });
  const chat = must(await store.createConversation({ projectId: project.id }), 'conversation');
  expect(await projects.resolveDefaults(project.id)).toEqual({
    ...global, effort: 'low', permission: 'read-only', cwd: `${project.internalPath}/workspace`,
  });
  await expect(projects.update(project.id, { path: `${dir}/missing`, name: 'Ganti' })).rejects.toThrow('Folder proyek');
  // update() returns ProjectRecord while list() returns narrowed ProjectView[].
  expect(await projects.list()).toEqual([must(auto, 'updated project') as unknown as Awaited<ReturnType<typeof projects.list>>[number]]);
  await projects.update(project.id, {
    defaultAgent: 'agy', defaultModel: 'neon', defaultEffort: null,
  });
  const defaults = await projects.resolveDefaults(project.id);
  expect(defaults).toEqual({ ...global, agent: 'agy', model: 'neon', permission: 'read-only', cwd: `${project.internalPath}/workspace` });
  expect({ ...defaults, effort: 'max' }).toMatchObject({ agent: 'agy', effort: 'max' });

  expect(await projects.archive(project.id)).toMatchObject({ archived: true });
  expect(await projects.list()).toEqual([]);
  expect(await projects.list({ archived: true })).toHaveLength(1);
  expect(await store.getConversation(chat.id)).toEqual(chat);
  expect(await projects.resolveDefaults(project.id)).toEqual(defaults);
  await projects.archive(project.id, false);
  expect(await projects.list()).toHaveLength(1);
}));

test('ignores stored default choices that the app does not recognize', () => withStoreDir(async dir => {
  const platform = platformWithHome(dir);
  const store = await openStore(platform, { dir });
  const projects = createProjectService(platform, store);
  await store.setSetting(DEFAULTS_SETTING, { agent: 'gemini', effort: 'xhigh', permission: 'root', model: 3 });
  expect(await projects.resolveDefaults()).toEqual({
    agent: 'claude', model: undefined, effort: 'medium', permission: 'edit', cwd: '~',
  });
  const project = must(await projects.create({ name: 'Rusak', path: dir, defaultAgent: 'codex', defaultEffort: 'turbo', permission: 'root' }), 'project');
  expect(await projects.list()).toEqual([expect.objectContaining({
    defaultAgent: 'codex', defaultEffort: null, permission: null,
  })]);
  expect(await projects.resolveDefaults(project.id)).toMatchObject({ agent: 'codex', effort: 'medium', permission: 'edit' });
}));

test('name-only projects have isolated storage and keep their workspace after a folder is added or the project is deleted', () => withStoreDir(async dir => {
  const platform = platformWithHome(dir);
  const store = await openStore(platform, { dir });
  const service = createProjectService(platform, store);
  const project = must(await service.create({ name: 'Riset' }), 'project');
  const internal = `${dir}/.stasiunai/projects/${project.id}`;
  const workspace = `${internal}/workspace`;
  expect(project).toMatchObject({ internalPath: internal, path: '' });
  expect(await platform.fs.readText(`${workspace}/CLAUDE.md`)).toBe('@AGENTS.md\n');
  await platform.fs.writeText(`${workspace}/AGENTS.md`, 'Aturan bersama');
  await platform.fs.writeText(`${workspace}/notes.md`, 'Dokumen');
  const chat = must(await store.createConversation({ projectId: project.id }), 'chat');
  expect((await service.resolveDefaults(project.id)).cwd).toBe(workspace);

  const missing = `${dir}/external`;
  await platform.fs.mkdirp(missing);
  await service.addFolder(project.id, missing);
  await service.update(project.id, { name: 'Riset Baru' });
  const reopened = await openStore(platform, { dir });
  expect((await reopened.getProject(project.id))?.internalPath).toBe(internal);
  expect(await reopened.getEffectiveChatLocations(chat.id)).toMatchObject([{ workingPath: workspace }]);
  await rename(missing, `${dir}/moved-external`);
  expect((await service.resolveDefaults(project.id)).cwd).toBe(workspace);
  await reopened.deleteProject(project.id);
  expect(await platform.fs.readText(`${workspace}/AGENTS.md`)).toBe('Aturan bersama');
  expect(await platform.fs.readText(`${workspace}/notes.md`)).toBe('Dokumen');
  const replacement = must(await service.create({ name: 'Riset Baru' }), 'replacement');
  expect(replacement.id).not.toBe(project.id);
}));

test('a folder moved on disk is reported, reconnected, and detached without touching other projects or its files', () => withStoreDir(async dir => {
  const platform = platformWithHome(dir);
  const store = await openStore(platform, { dir });
  const service = createProjectService(platform, store);
  const original = `${dir}/api`;
  const moved = `${dir}/moved/api`;
  await Promise.all([platform.fs.mkdirp(original), platform.fs.mkdirp(`${dir}/moved`)]);
  await platform.fs.writeText(`${original}/notes.md`, 'API');
  const first = must(await service.create({ name: 'Satu', path: original }), 'first project');
  const second = must(await service.create({ name: 'Dua', path: original }), 'second project');
  const chat = must(await store.createConversation({ projectId: first.id }), 'chat');
  const folder = must((await service.listFolders(first.id))[0], 'folder');
  expect(folder.info).not.toBeNull();

  await rename(original, moved);
  expect((await service.listFolders(first.id))[0]?.info).toBeNull();
  await service.changeFolder(first.id, folder.id, 'reconnect', moved);
  expect(await service.listFolders(first.id)).toMatchObject([{ id: folder.id, path: moved, primary: true }]);
  expect(await store.getEffectiveChatLocations(chat.id)).toMatchObject([{ workingPath: original, detached: true }]);

  await service.changeFolder(first.id, folder.id, 'detach');
  expect(await service.listFolders(first.id)).toEqual([]);
  expect(await service.listFolders(second.id)).toMatchObject([{ path: original, primary: true }]);
  expect(await platform.fs.readText(`${moved}/notes.md`)).toBe('API');
}));

test('rejects symlinks in internal project storage and the default workspace', () => withStoreDir(async dir => {
  const platform = platformWithHome(dir);
  const store = await openStore(platform, { dir });
  const service = createProjectService(platform, store);
  const parent = `${dir}/.stasiunai/projects`;
  const external = `${dir}/external`;
  await platform.fs.mkdirp(external);
  await platform.fs.mkdirp(parent);
  await symlink(external, `${parent}/unsafe`);
  await expect(service.create({ name: 'Unsafe', id: 'unsafe' })).rejects.toThrow('direktori biasa');
  expect(await platform.fs.list(external)).toEqual([]);
  expect(await store.getProject('unsafe')).toBeNull();

  const project = must(await service.create({ name: 'Workspace', path: external }), 'project');
  const internal = must(project.internalPath, 'internal path');
  await rename(`${internal}/workspace`, `${internal}/original`);
  await symlink(external, `${internal}/workspace`);
  await expect(ensureProjectStorage(platform, internal, true)).rejects.toThrow('direktori biasa');
  expect(await platform.fs.list(external)).toEqual([]);
}));
