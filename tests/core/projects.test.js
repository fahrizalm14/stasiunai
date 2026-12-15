import { expect, test } from 'bun:test';
import { createProjectService, DEFAULTS_SETTING } from '../../src/core/projects.js';
import { openStore } from '../../src/core/store/repo.js';
import { createNodePlatform } from '../../src/platform/node.js';
import { withStoreDir } from '../store/fixture.js';

const platform = createNodePlatform();

test('validates project folders, layers defaults, and archives projects with their links intact', () => withStoreDir(async dir => {
  const store = await openStore(platform, { dir });
  const projects = createProjectService(platform, store);
  expect(await projects.resolveDefaults()).toEqual({
    agent: 'claude', model: undefined, effort: 'medium', permission: 'edit', cwd: '~', remote: false,
  });
  const global = { agent: 'codex', model: 'gpt-6', effort: 'high', permission: 'edit', cwd: '~', remote: true };
  await store.setSetting(DEFAULTS_SETTING, global);
  expect(await projects.resolveDefaults()).toEqual(global);
  expect(await projects.resolveDefaults('missing')).toEqual(global);
  await expect(projects.create({ name: 'Hilang', path: `${dir}/missing` })).rejects.toThrow('Folder proyek');
  await expect(projects.create({ name: 'Berkas', path: `${dir}/stasiunai.db` })).rejects.toThrow('Folder proyek');

  const project = await projects.create({ name: 'Tim', path: dir, defaultEffort: 'low', permission: 'read-only' });
  const chat = await store.createConversation({ projectId: project.id });
  expect(await projects.resolveDefaults(project.id)).toEqual({
    ...global, effort: 'low', permission: 'read-only', cwd: dir, remote: false,
  });
  await expect(projects.update(project.id, { path: `${dir}/missing`, name: 'Ganti' })).rejects.toThrow('Folder proyek');
  expect(await projects.list()).toEqual([project]);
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
