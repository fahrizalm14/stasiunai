import { expect, test } from 'bun:test';
import { symlink } from 'node:fs/promises';
import { appProjectFolder } from '../../src/core/cli-skills.js';
import { catalog } from '../../src/core/extensions.js';
import { migrations } from '../../src/core/store/migrate.js';
import { openStore } from '../../src/core/store/repo.js';
import { createSqlite } from '../../src/core/store/sqlite.js';
import { createNodePlatform } from '../../src/platform/node.js';
import { withStoreDir } from './fixture.js';

const platform = createNodePlatform();

test('migrates legacy folder choices and Git metadata once, preserving sessions and PRs', () => withStoreDir(async dir => {
  const host = createNodePlatform();
  const platform = { ...host, fs: { ...host.fs, home: async () => dir } };
  await openStore(platform, { dir, migrations: migrations.filter(migration => migration.version < 22) });
  const db = createSqlite(platform, `${dir}/stasiunai.db`);
  const path = `${dir}/Web 日本語`;
  const alias = `${dir}/alias`;
  await platform.fs.mkdirp(path);
  await symlink(path, alias);
  const canonical = (await platform.proc.run('/bin/realpath', [path])).stdout.trim();
  const internal = `${dir}/${appProjectFolder(canonical)}`;
  await platform.fs.mkdirp(`${internal}/skills/project-demo`);
  await platform.fs.writeText(`${internal}/skills/project-demo/SKILL.md`,
    '---\nname: project-demo\ndescription: A test skill\n---\nUse the test fixture.');
  await db.transaction(`
    INSERT INTO projects (id, name, path, created_at, updated_at)
    VALUES ('project', 'Proyek', :alias, 1, 1), ('empty', 'Kosong', '', 1, 1);
    INSERT INTO conversations (id, project_id, title, folder_path, worktree_path, worktree_repo,
      worktree_base, git_base_head, created_at, updated_at)
    VALUES ('normal', 'project', 'Normal', NULL, NULL, NULL, NULL, 'base', 1, 1),
      ('custom', 'project', 'Khusus', '/custom', NULL, NULL, NULL, NULL, 1, 1),
      ('tree', 'project', 'Worktree', NULL, '/worktree', :alias, 'tree-base', NULL, 1, 1),
      ('empty-chat', 'empty', 'Kosong', NULL, NULL, NULL, NULL, NULL, 1, 1),
      ('solo', NULL, 'Mandiri', '/solo', NULL, NULL, NULL, NULL, 1, 1);
    INSERT INTO agent_sessions (id, conversation_id, agent, session_id, started_at)
    VALUES ('session', 'tree', 'codex', 'legacy-cli', 1);
    INSERT INTO conversation_pull_requests (conversation_id, host, owner, repo, number, title, url, state, added_at)
    VALUES ('tree', 'github.com', 'owner', 'repo', 12, '', 'https://github.com/owner/repo/pull/12', 'open', 1);
  `, { alias });

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const store = await openStore(platform, { dir });
    expect((await store.getProject('project'))?.internalPath).toBe(internal);
    expect((await catalog(platform, store, alias, 'normal', 'Skills')).items.map(item => item.name)).toContain('project-demo');
    expect(await store.listProjectFolders('project')).toEqual([
      { id: 'primary:project', projectId: 'project', path: alias,
        canonicalPath: await platform.proc.run('/bin/realpath', [path]).then(result => result.stdout.trim()),
        name: 'alias', position: 0, primary: true },
    ]);
    expect(await store.getEffectiveChatLocations('normal')).toMatchObject([
      { folderId: 'primary:project', workingPath: alias, gitBaseHead: 'base' },
    ]);
    expect(await store.getEffectiveChatLocations('custom')).toMatchObject([{ workingPath: '/custom', folderId: null }]);
    expect(await store.getEffectiveChatLocations('solo')).toMatchObject([{ workingPath: '/solo' }]);
    expect(await store.getEffectiveChatLocations('empty-chat')).toMatchObject([{ workingPath: `${dir}/.stasiunai/projects/empty/workspace` }]);
    expect(await store.getEffectiveChatLocations('tree')).toMatchObject([
      { originPath: alias, workingPath: '/worktree', mode: 'worktree', gitBaseHead: 'tree-base', snapshotRef: '/worktree',
        pullRequestUrls: ['https://github.com/owner/repo/pull/12'] },
    ]);
    expect(await store.listLatestAgentSessions('tree')).toMatchObject([{ sessionId: 'legacy-cli' }]);
    expect(await store.listChatPullRequests('tree')).toMatchObject([{ number: 12 }]);
    expect(await db.query('SELECT folder_origin_path AS path FROM conversation_pull_requests;')).toEqual([{ path: alias }]);
  }
}));

test('stores ordered folder selections, rejects aliases and rolls back invalid choices', () => withStoreDir(async dir => {
  const paths = [`${dir}/first/api`, `${dir}/second/api`, `${dir}/replacement`];
  await Promise.all(paths.map(path => platform.fs.mkdirp(path)));
  const [first, second, replacement] = paths as [string, string, string];
  const alias = `${dir}/alias`;
  await symlink(second, alias);
  const store = await openStore(platform, { dir });
  await store.createProject({ id: 'project', name: 'Project', path: first });
  const [primary] = await store.listProjectFolders('project');
  const extra = await store.addProjectFolder('project', second);
  await expect(store.addProjectFolder('project', alias)).rejects.toThrow('UNIQUE');
  await store.createConversation({ id: 'chat', projectId: 'project' });
  await store.createConversation({ id: 'tree', projectId: 'project' });
  const subfolder = `${first}/src`;
  await store.updateConversation('tree', {
    folderPath: subfolder, worktreePath: '/worktree', worktreeRepo: first, worktreeBase: 'base',
  }, { sourceBranch: 'feature' });
  expect(await store.getEffectiveChatLocations('tree')).toMatchObject([
    { originPath: subfolder, workingPath: '/worktree', sourceBranch: 'feature', gitBaseHead: 'base' },
  ]);
  await store.selectChatFolders('chat', [extra]);
  expect(await store.getEffectiveChatLocations('chat')).toMatchObject([{ workingPath: second }]);
  await store.selectChatFolders('chat', [extra, primary.id]);
  await expect(store.selectChatFolders('chat', [extra, 'unknown'])).rejects.toThrow();
  await store.updateProject('project', { path: second });
  expect(await store.listProjectFolders('project')).toMatchObject([{ primary: false }, { id: extra, primary: true }]);
  await store.updateProject('project', { path: replacement });
  expect(await store.getEffectiveChatLocations('chat')).toMatchObject([
    { workingPath: second, position: 0 }, { workingPath: first, position: 1 },
  ]);
  await store.saveAgentSession({ conversationId: 'chat', agent: 'codex', sessionId: 'bound' });
  await expect(store.selectChatFolders('chat', [extra])).rejects.toThrow();
  expect(await store.getEffectiveChatLocations('chat')).toHaveLength(2);
}));

test('keeps workspace and chat locations when changing and detaching project folders', () => withStoreDir(async dir => {
  const host = createNodePlatform();
  const platform = { ...host, fs: { ...host.fs, home: async () => dir } };
  const store = await openStore(platform, { dir });
  const first = `${dir}/web`;
  const second = `${dir}/api`;
  await Promise.all([platform.fs.mkdirp(first), platform.fs.mkdirp(second)]);
  const project = await store.createProject({ name: 'Proyek' });
  const projectId = project!.id;
  const workspace = `${project!.internalPath}/workspace`;
  await store.createConversation({ id: 'workspace-chat', projectId });
  const web = await store.addProjectFolder(projectId, first);
  const api = await store.addProjectFolder(projectId, second);
  await store.createConversation({ id: 'web-chat', projectId });
  await store.changeProjectFolder(projectId, api, 'primary');
  await store.createConversation({ id: 'api-chat', projectId });
  expect(await store.getEffectiveChatLocations('workspace-chat')).toMatchObject([{ workingPath: workspace, detached: false }]);
  expect(await store.getEffectiveChatLocations('web-chat')).toMatchObject([{ workingPath: first, folderId: web }]);
  expect(await store.getEffectiveChatLocations('api-chat')).toMatchObject([{ workingPath: second, folderId: api }]);
  const db = createSqlite(platform, `${dir}/stasiunai.db`);
  await db.write(`INSERT INTO turn_queue (id, conversation_id, prompt, agent, cwd, created_at)
    VALUES ('queued', 'api-chat', 'fixture', 'codex', :cwd, 1);`, { cwd: second });
  await expect(store.changeProjectFolder(projectId, api, 'detach')).rejects.toThrow('masih dipakai');
  await db.write("UPDATE turn_queue SET status = 'done' WHERE id = 'queued';");
  await store.changeProjectFolder(projectId, api, 'detach');
  expect((await store.getProject(projectId))?.path).toBe(first);
  expect(await store.getEffectiveChatLocations('api-chat')).toMatchObject([{ workingPath: second, detached: true }]);
  await store.chooseConversationFolder('api-chat', first);
  expect(await store.getEffectiveChatLocations('api-chat')).toMatchObject([{ workingPath: first, folderId: web, detached: false }]);
  const replacement = `${dir}/new-web`;
  await platform.fs.mkdirp(replacement);
  await store.changeProjectFolder(projectId, web, 'reconnect', { path: replacement, canonicalPath: replacement, name: 'web' });
  expect((await store.getProject(projectId))?.path).toBe(replacement);
  expect(await store.getEffectiveChatLocations('web-chat')).toMatchObject([{ workingPath: first, detached: true }]);
  await store.changeProjectFolder(projectId, web, 'detach');
  await store.createConversation({ id: 'new-workspace-chat', projectId });
  expect(await store.getEffectiveChatLocations('new-workspace-chat')).toMatchObject([{ workingPath: workspace }]);
  expect(await platform.fs.exists(second)).toBe(true);
}));

test('creates a project and all selected folders in a single transaction', () => withStoreDir(async dir => {
  const store = await openStore(platform, { dir });
  const first = `${dir}/Web 日本語`;
  const second = `${dir}/API`;
  const alias = `${dir}/Alias`;
  await Promise.all([platform.fs.mkdirp(first), platform.fs.mkdirp(second)]);
  await symlink(first, alias);
  await expect(store.createProject({ id: 'duplicate', name: 'Duplicate', path: first, additionalFolders: [second, alias] }))
    .rejects.toThrow('UNIQUE');
  expect(await store.getProject('duplicate')).toBeNull();
  const project = await store.createProject({ name: 'Proyek', path: second, additionalFolders: [first] });
  expect(await store.listProjectFolders(project!.id)).toMatchObject([
    { path: second, primary: true, position: 0 },
    { path: first, primary: false, position: 1 },
  ]);
}));
