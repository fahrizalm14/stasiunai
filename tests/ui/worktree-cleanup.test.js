import { expect, test } from 'bun:test';
import { realpath, writeFile } from 'node:fs/promises';
import { createNodePlatform } from '../../src/platform/node.js';
import { openStore } from '../../src/core/store/repo.js';
import { createConversationService } from '../../src/core/conversations.js';
import { createConversation, createStore } from '../../src/ui/state.js';
import { createChatTurns } from '../../src/ui/turns.js';
import { createTaskFeatures } from '../../src/ui/task-wiring.js';
import { createPersistence } from '../../src/ui/persist.js';
import { getVisibleConversations } from '../../src/ui/stored-chat.js';
import { withStoreDir } from '../store/fixture.js';
import { withDOM } from './dom-fixture.js';

const nodePlatform = createNodePlatform();
const git = (platform, cwd, ...args) => platform.proc.run('/usr/bin/git', [
  '-c', 'user.email=t@t', '-c', 'user.name=t', ...args,
], { cwd });

const until = async (check, label = 'condition') => {
  const deadline = Date.now() + 5_000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await Bun.sleep(5);
  }
};

function controlledAgent() {
  const runs = [];
  async function* startTurn(_platform, _agent, options) {
    const gate = Promise.withResolvers();
    const run = { agent: _agent, options, release: (events = []) => gate.resolve(events) };
    runs.push(run);
    yield { type: 'session', sessionId: options.sessionId ?? `session-${runs.length}` };
    const events = await gate.promise;
    yield* events;
    if (!events.some(event => event.type === 'done')) yield { type: 'done', status: options.signal.aborted ? 'stopped' : 'success' };
  }
  return { runs, startTurn };
}

async function createEnv(dir, { policy = 'auto' } = {}) {
  const home = await realpath(dir);
  const platform = { ...nodePlatform, fs: { ...nodePlatform.fs, home: async () => home } };
  const repoDir = `${home}/repo`;
  await platform.fs.mkdirp(repoDir);
  await git(platform, repoDir, 'init', '-q');
  await writeFile(`${repoDir}/note.md`, 'awal\n');
  await git(platform, repoDir, 'add', 'note.md');
  await git(platform, repoDir, 'commit', '-q', '-m', 'awal');
  const repo = await openStore(platform, { dir: `${home}/store` });
  const chats = createConversationService(platform, repo);
  const store = createStore();
  store.state.platformMode = 'bridge';
  store.state.modelsByAgent.claude = [{ id: 'sonnet', label: 'Sonnet', efforts: ['medium'] }];
  const project = await repo.createProject({ name: 'Proyek', path: repoDir, worktreePolicy: policy });
  store.state.projects.push(project);
  const agent = controlledAgent();
  const toasts = [];
  let turns;
  const features = createTaskFeatures({
    store, getTurns: () => turns,
    persistence: { getRepo: () => repo, getChatsService: () => chats, ensureLoaded: async conv => { conv.loaded = true; } },
    quota: { status: () => ({ state: 'available' }), attachRepo: async () => {} },
    getPlatform: () => platform,
  });
  features.setToast((message, options) => toasts.push({ message, tone: options?.tone }));
  turns = createChatTurns({
    store, getPlatform: () => platform, getChats: () => chats, startTurn: agent.startTurn,
    scheduleFrame: queueMicrotask, getPermissionEnv: () => ({ platformKind: 'bridge', accessState: 'granted' }),
    onTurnSettled: (conv, _agent, message, info) => features.onTurnSettled(conv, message, info),
  });
  const chat = () => {
    const conv = createConversation({
      cwd: repoDir, projectId: project.id, activeModel: 'sonnet', activePermission: 'edit',
    });
    store.state.conversations.push(conv);
    store.state.activeConversationId = conv.id;
    return conv;
  };
  return { home, platform, repoDir, repo, store, features, agent, toasts, chat };
}

test('a finished turn keeps its clean and dirty worktrees until the chat is archived', () => withStoreDir(async dir => {
  await withDOM(async () => {
    const env = await createEnv(dir);
    const a = env.chat();
    const b = env.chat();
    await env.features.queue.submit(a, { prompt: 'utama' });
    await until(() => env.agent.runs.length === 1, 'first run');
    await env.features.submit(b, { prompt: 'di worktree' });
    await until(() => env.agent.runs.length === 2, 'worktree run');
    const worktreePath = env.agent.runs[1].options.cwd;
    expect(worktreePath.startsWith(`${env.home}/.stasiunai/worktrees/`)).toBe(true);
    expect(b.worktree).toMatchObject({ path: worktreePath });
    expect(await env.repo.getConversation(b.id)).toMatchObject({ worktreePath });

    env.agent.runs[1].release([{ type: 'text', delta: 'selesai' }]);
    await until(() => !b.running, 'turn settled');
    await Bun.sleep(30);
    expect(b.worktree).toMatchObject({ path: worktreePath });
    expect(await env.platform.fs.exists(worktreePath)).toBe(true);
    expect(await env.repo.getConversation(b.id)).toMatchObject({ worktreePath });

    const c = env.chat();
    await env.features.submit(c, { prompt: 'ubah file' });
    await until(() => env.agent.runs.length === 3, 'dirty worktree run');
    const dirtyPath = env.agent.runs[2].options.cwd;
    await writeFile(`${dirtyPath}/note.md`, 'perubahan\n');
    env.agent.runs[2].release([{ type: 'text', delta: 'selesai' }]);
    await until(() => !c.running && env.features.queue.queued(c.id).length === 0, 'dirty turn settled');
    await Bun.sleep(30);
    expect(c.worktree).toMatchObject({ path: dirtyPath });
    expect(await env.platform.fs.readText(`${dirtyPath}/note.md`)).toBe('perubahan\n');

    env.agent.runs[0].release([{ type: 'text', delta: 'selesai' }]);
    await until(() => !a.running && !c.running, 'idle');
  });
}), 20_000);

test('archive waits for the configured worktree cleanup hook before hiding the chat', async () => {
  const defaults = { agent: 'claude', model: 'sonnet', cwd: '/repo', permission: 'edit', effort: 'medium' };
  const order = [];
  const base = 'b'.repeat(40);
  const rows = [{
    id: 'a', title: 'Arsip', createdAt: 1, updatedAt: 2,
    worktreePath: '/home/.stasiunai/worktrees/repo-a', worktreeBase: base, worktreeRepo: '/repo',
  }];
  const store = createStore();
  store.state.platformMode = 'bridge';
  const persistence = createPersistence({
    store,
    openStoreImpl: async () => ({ getSetting: async () => defaults }),
    createChats: () => ({
      list: async () => rows.filter(row => !row.archived),
      archive: async (id, archived) => {
        order.push(['archive', id, archived]);
        rows[0].archived = archived;
        return { ...rows[0], archived };
      },
    }),
    createProjects: () => ({ list: async () => [], resolveDefaults: async () => defaults }),
    onArchiveConversation: async conv => {
      order.push(['cleanup', conv.id, conv.worktree?.path]);
      await Bun.sleep(5);
    },
  });
  await persistence.init({ kind: 'bridge' });
  const conv = store.state.conversations.find(item => item.id === 'a');
  expect(conv.worktree?.path).toBe(rows[0].worktreePath);

  await persistence.archiveConversation('a');
  expect(order).toEqual([
    ['archive', 'a', true],
    ['cleanup', 'a', rows[0].worktreePath],
  ]);
  expect(conv.archived).toBe(true);
  expect(getVisibleConversations(store.state).some(item => item.id === 'a')).toBe(false);
});
