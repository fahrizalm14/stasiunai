import { expect, test } from 'bun:test';
import { realpath, writeFile } from 'node:fs/promises';
import { createNodePlatform } from '../../src/platform/node.js';
import { openStore } from '../../src/core/store/repo.js';
import { createConversationService } from '../../src/core/conversations.js';
import { createWorktree, inspectRepo } from '../../src/core/worktree.js';
import { createConversation, createStore } from '../../src/ui/state.js';
import { createChatTurns } from '../../src/ui/turns.js';
import { createMemoryServices } from '../../src/ui/memory-services.js';
import { withStoreDir } from '../store/fixture.js';

const nodePlatform = createNodePlatform();
const git = (platform, cwd, ...args) => platform.proc.run('/usr/bin/git', [
  '-c', 'user.email=t@t', '-c', 'user.name=t', ...args,
], { cwd });

const until = async (check, label = 'condition') => {
  const deadline = Date.now() + 4_000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await Bun.sleep(5);
  }
};

test('every adapter starts a new worktree session with the context note once and keeps writes inside it', () => withStoreDir(async dir => {
  const home = await realpath(dir);
  const platform = { ...nodePlatform, fs: { ...nodePlatform.fs, home: async () => home } };
  const repoDir = `${home}/repo`;
  await platform.fs.mkdirp(repoDir);
  await git(platform, repoDir, 'init', '-q');
  await platform.proc.run('/usr/bin/git', ['-C', repoDir, 'symbolic-ref', 'HEAD', 'refs/heads/main'], { cwd: repoDir });
  await writeFile(`${repoDir}/note.md`, 'awal\n');
  await git(platform, repoDir, 'add', '-A');
  await git(platform, repoDir, 'commit', '-q', '-m', 'awal');
  const base = await inspectRepo(platform, repoDir);

  const repo = await openStore(platform, { dir: `${home}/store` });
  const chats = createConversationService(platform, repo);
  const store = createStore();
  store.state.platformMode = 'bridge';
  for (const agent of ['claude', 'codex', 'agy']) {
    store.state.modelsByAgent[agent] = [{ id: 'model', label: 'Model', efforts: ['medium'] }];
  }
  const project = await repo.createProject({
    name: 'Proyek', path: repoDir, setupCommand: '/bin/echo siap-setup',
  });
  store.state.projects.push(project);

  const runs = [];
  async function* startTurn(_platform, agent, options) {
    runs.push({ agent, options });
    const sessionId = options.sessionId ?? `session-${agent}-${runs.length}`;
    yield { type: 'session', sessionId };
    yield { type: 'text', delta: 'ok' };
    yield { type: 'done', status: 'success' };
  }
  const memory = createMemoryServices({ getPlatform: () => platform, getRepo: () => repo, root: `${home}/.stasiunai` });
  const turns = createChatTurns({
    store, getPlatform: () => platform, getChats: () => chats, startTurn,
    prepareContext: input => memory.prepareContext(input),
    scheduleFrame: queueMicrotask, getPermissionEnv: () => ({ platformKind: 'bridge', accessState: 'granted' }),
  });

  for (const agent of ['claude', 'codex', 'agy']) {
    const conv = createConversation({
      cwd: repoDir, projectId: project.id, activeAgent: agent, activeModel: 'model', activePermission: 'edit',
    });
    store.state.conversations.push(conv);
    store.state.activeConversationId = conv.id;
    const worktree = await createWorktree(platform, { repo: repoDir, base: base.head, conversationId: conv.id });
    conv.worktree = worktree;
    conv.workdirMode = 'worktree';
    conv.cwd = worktree.path;

    expect(turns.send(`halo ${agent}`)).toBe(true);
    const run = () => runs.find(entry => entry.agent === agent);
    await until(() => run(), `${agent} run`);
    await until(() => !conv.running, `${agent} done`);

    const { options } = run();
    expect(options.cwd).toBe(worktree.path);
    expect(options.protectWrites).toBe(true);
    expect(options.prompt).toContain('Konteks worktree:');
    expect(options.prompt).toContain(worktree.path);
    expect(options.prompt).toContain(repoDir);
    expect(options.prompt).toContain(base.head.slice(0, 7));
    expect(options.prompt).toContain('Jangan ubah folder asal');
    expect(options.prompt).toContain('/bin/echo siap-setup');
    expect(options.prompt.match(/Konteks worktree:/g)).toHaveLength(1);

    expect(options.prompt).toContain('"worktree":true');
    const before = runs.length;
    expect(turns.send('lanjut')).toBe(true);
    await until(() => runs.length > before, 'resume run');
    await until(() => !conv.running, 'resume done');
    expect(runs.at(-1).options).toMatchObject({
      prompt: 'lanjut', sessionId: conv.sessions[agent], cwd: worktree.path, protectWrites: true,
    });
  }
}), 15_000);

test('protectWrites stays enabled when chat cwd differs only by a trailing slash', async () => {
  const store = createStore();
  store.state.platformMode = 'bridge';
  store.state.modelsByAgent.codex = [{ id: 'model', label: 'Model', efforts: ['medium'] }];
  const conv = createConversation({
    cwd: '/tmp/wt/', activeAgent: 'codex', activeModel: 'model', activePermission: 'ask',
  });
  conv.worktree = { path: '/tmp/wt', repo: '/tmp/repo', base: 'abcdef1234567890' };
  store.state.conversations.push(conv);
  store.state.activeConversationId = conv.id;
  let captured = null;
  const turns = createChatTurns({
    store, getPlatform: () => ({ kind: 'bridge' }), scheduleFrame: queueMicrotask,
    startTurn: async function* (_platform, _agent, options) {
      captured = options;
      yield { type: 'done', status: 'success' };
    },
  });
  expect(turns.send('cek izin')).toBe(true);
  await until(() => !conv.running, 'trailing slash turn');
  expect(captured.protectWrites).toBe(true);
});
