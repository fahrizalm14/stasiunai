import { expect, test } from 'bun:test';
import { createProjectService, DEFAULTS_SETTING } from '../../src/core/projects.js';
import { openStore } from '../../src/core/store/repo.js';
import { createNodePlatform } from '../../src/platform/node.js';
import { withStoreDir } from '../store/fixture.js';
import { must } from '../platform/mock.js';

const platform = createNodePlatform();

test('validates project folders, layers defaults, and archives projects with their links intact', () => withStoreDir(async dir => {
  const store = await openStore(platform, { dir });
  const projects = createProjectService(platform, store);
  expect(await projects.resolveDefaults()).toEqual({
    agent: 'claude', model: undefined, effort: 'medium', permission: 'edit', cwd: '~', remote: false,
  });
  const global = { agent: 'codex', model: 'gpt-6', effort: 'high', permission: 'edit', cwd: '~', remote: true } as const;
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
    ...global, effort: 'low', permission: 'read-only', cwd: dir, remote: false,
  });
  await expect(projects.update(project.id, { path: `${dir}/missing`, name: 'Ganti' })).rejects.toThrow('Folder proyek');
  // update() returns ProjectRecord while list() returns narrowed ProjectView[].
  expect(await projects.list()).toEqual([must(auto, 'updated project') as unknown as Awaited<ReturnType<typeof projects.list>>[number]]);
  await projects.update(project.id, {
    defaultAgent: 'agy', defaultModel: 'neon', defaultEffort: null, remote: true,
  });
  const defaults = await projects.resolveDefaults(project.id);
  expect(defaults).toEqual({ ...global, agent: 'agy', model: 'neon', permission: 'read-only', cwd: dir });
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
  const store = await openStore(platform, { dir });
  const projects = createProjectService(platform, store);
  await store.setSetting(DEFAULTS_SETTING, { agent: 'gemini', effort: 'xhigh', permission: 'root', model: 3, remote: 'ya' });
  expect(await projects.resolveDefaults()).toEqual({
    agent: 'claude', model: undefined, effort: 'medium', permission: 'edit', cwd: '~', remote: false,
  });
  const project = must(await projects.create({ name: 'Rusak', path: dir, defaultAgent: 'codex', defaultEffort: 'turbo', permission: 'root' }), 'project');
  expect(await projects.list()).toEqual([expect.objectContaining({
    defaultAgent: 'codex', defaultEffort: null, permission: null,
  })]);
  expect(await projects.resolveDefaults(project.id)).toMatchObject({ agent: 'codex', effort: 'medium', permission: 'edit' });
}));
