import { expect, test } from 'bun:test';
import { realpath, writeFile } from 'node:fs/promises';
import { createNodePlatform } from '../../src/platform/node.js';
import { openStore } from '../../src/core/store/repo.js';
import { createConversationService } from '../../src/core/conversations.js';
import { createConversation, createStore, type Conversation, type Project } from '../../src/ui/state.js';
import { createChatTurns } from '../../src/ui/turns.js';
import { createTaskFeatures, type TaskFeaturesDeps } from '../../src/ui/task-wiring.js';
import { withStoreDir } from '../store/fixture.js';
import { requireItem, requireLast, withDOM } from './dom-fixture.js';
import { partial } from './partial-fixtures.js';
import type { AgentEvent, AgentId } from '../../src/core/types.js';
import type { AgentOptions } from '../../src/core/agents/common.js';
import type { Platform } from '../../src/platform/contract.js';
import type { ProjectFields } from '../../src/core/store/records.js';

const nodePlatform = createNodePlatform();
const git = (platform: Platform, cwd: string, ...args: string[]) => platform.proc.run('/usr/bin/git', [
  '-c', 'user.email=t@t', '-c', 'user.name=t', ...args,
], { cwd });

const until = async (check: () => unknown, label = 'condition') => {
  const deadline = Date.now() + 4_000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await Bun.sleep(5);
  }
};

function controlledAgent() {
  const runs: { options: AgentOptions; release: (events?: AgentEvent[]) => void }[] = [];
  async function* startTurn(_platform: Platform, _agent: AgentId, options: AgentOptions): AsyncGenerator<AgentEvent> {
    const gate = Promise.withResolvers<AgentEvent[]>();
    const run = { options, release: (events: AgentEvent[] = []) => gate.resolve(events) };
    runs.push(run);
    yield { type: 'session', sessionId: options.sessionId ?? `session-${runs.length}` };
    yield* await gate.promise;
    yield { type: 'done', status: options.signal?.aborted ? 'stopped' : 'success' };
  }
  return { runs, startTurn };
}

async function createEnv(dir: string, projectInput: ProjectFields = {}) {
  const home = await realpath(dir);
  const platform: Platform = { ...nodePlatform, fs: { ...nodePlatform.fs, home: async () => home } };
  const repoDir = `${home}/repo`;
  await platform.fs.mkdirp(repoDir);
  await git(platform, repoDir, 'init', '-q');
  await writeFile(`${repoDir}/note.md`, 'awal\n');
  await writeFile(`${repoDir}/.gitignore`, '.env\n');
  await writeFile(`${repoDir}/.worktreeinclude`, '.env\n');
  await git(platform, repoDir, 'add', '-A');
  await git(platform, repoDir, 'commit', '-q', '-m', 'awal');
  const repo = await openStore(platform, { dir: `${home}/store` });
  const chats = createConversationService(platform, repo);
  const store = createStore();
  store.state.platformMode = 'bridge';
  store.state.modelsByAgent.claude = [{ id: 'sonnet', label: 'Sonnet', efforts: ['medium'] }];
  const project = await repo.createProject({
    name: 'Proyek', path: repoDir, worktreePolicy: 'auto', ...projectInput,
  });
  if (!project) throw new Error('Expected created project');
  store.state.projects.push(project as Project);
  const agent = controlledAgent();
  const toasts: { message: string; tone?: string }[] = [];
  let turns!: ReturnType<typeof createChatTurns>;
  const features = createTaskFeatures({
    store, getTurns: () => turns,
    persistence: partial<TaskFeaturesDeps['persistence']>({
      getRepo: () => repo,
      getChatsService: () => chats,
      ensureLoaded: async conv => { conv.loaded = true; },
    }),
    quota: partial<TaskFeaturesDeps['quota']>({
      status: () => partial<ReturnType<TaskFeaturesDeps['quota']['status']>>({ state: 'available' }),
      attachRepo: async () => {},
    }),
    getPlatform: () => platform,
  });
  features.setToast((message, options) => toasts.push({ message, tone: options?.tone }));
  turns = createChatTurns({
    store, getPlatform: () => platform, getChats: () => chats, startTurn: agent.startTurn,
    scheduleFrame: queueMicrotask, getPermissionEnv: () => ({ platformKind: 'bridge', accessState: 'granted' }),
    onTurnSettled: (conv, _agent, message, info) => features.queue.onSettled(conv, message, info),
  });
  const chat = (extra: Partial<Conversation> = {}) => {
    const conv = createConversation({
      cwd: repoDir, projectId: project.id, activeModel: 'sonnet', activePermission: 'edit', ...extra,
    });
    store.state.conversations.push(conv);
    store.state.activeConversationId = conv.id;
    return conv;
  };
  return { platform, repoDir, repo, store, features, agent, toasts, chat };
}

test('auto worktree copies ignored includes, carries uncommitted changes, and shows setup output as a work step', () => withStoreDir(async dir => {
  await withDOM(async () => {
    const env = await createEnv(dir, { worktreeCarryChanges: true, setupCommand: '/bin/echo siap-setup' });
    const secret = 'JANGAN-TAMPIL-RAHASIA';
    await writeFile(`${env.repoDir}/.env`, secret);
    await writeFile(`${env.repoDir}/note.md`, 'ubah-lokal\n');
    await writeFile(`${env.repoDir}/untracked.txt`, 'baru\n');

    const a = env.chat();
    const b = env.chat();
    await env.features.queue.submit(a, { prompt: 'utama' });
    await until(() => env.agent.runs.length === 1, 'first run');
    await env.features.submit(b, { prompt: 'paralel' });
    await until(() => env.agent.runs.length === 2, 'auto worktree run');
    const run = requireItem(env.agent.runs, entry => entry.options.prompt.startsWith('paralel\n\nStasiunAI session: '), 'auto worktree run');
    const worktreePath = run.options.cwd ?? '';
    expect(await env.platform.fs.readText(`${worktreePath}/.env`)).toBe(secret);
    expect(await env.platform.fs.readText(`${worktreePath}/note.md`)).toBe('ubah-lokal\n');
    expect(await env.platform.fs.readText(`${worktreePath}/untracked.txt`)).toBe('baru\n');
    expect(await env.platform.fs.readText(`${env.repoDir}/note.md`)).toBe('ubah-lokal\n');

    const assistant = requireItem(b.messages.toReversed(), message => message.role === 'assistant', 'assistant message');
    expect(assistant.steps?.[0]).toMatchObject({
      kind: 'command', title: 'Setup proyek', detail: 'siap-setup', state: 'done',
      info: { op: 'command', command: '/bin/echo siap-setup' },
    });
    expect(JSON.stringify(b.messages)).not.toContain(secret);
    expect(env.toasts.some(item => item.message.includes('ikut dibawa'))).toBe(true);
    expect(env.toasts.every(item => !item.message.includes(secret))).toBe(true);

    env.agent.runs[1]?.release([{ type: 'text', delta: 'ok b' }]);
    env.agent.runs[0]?.release([{ type: 'text', delta: 'ok a' }]);
    await until(() => !a.running && !b.running && !env.features.queue.all().length, 'idle');
    const stored = await env.repo.listMessages(b.id);
    const storedAssistant = requireItem(stored, message => message.role === 'assistant', 'stored assistant');
    expect(storedAssistant.steps[0]).toMatchObject({ title: 'Setup proyek', detail: 'siap-setup' });
  });
}));

test('a failing setup command records an error work step without blocking the turn', () => withStoreDir(async dir => {
  await withDOM(async () => {
    const env = await createEnv(dir, { setupCommand: '/usr/bin/false' });
    const a = env.chat();
    const b = env.chat();
    await env.features.queue.submit(a, { prompt: 'utama' });
    await until(() => env.agent.runs.length === 1, 'first run');
    await env.features.submit(b, { prompt: 'paralel' });
    await until(() => env.agent.runs.length === 2, 'worktree run');
    const assistant = requireItem(b.messages.toReversed(), message => message.role === 'assistant', 'assistant message');
    expect(assistant.steps?.[0]).toMatchObject({ kind: 'command', state: 'error' });
    env.agent.runs[1]?.release([{ type: 'text', delta: 'ok b' }]);
    env.agent.runs[0]?.release([{ type: 'text', delta: 'ok a' }]);
    await until(() => !a.running && !b.running && !env.features.queue.all().length, 'idle');
    expect(b.messages.find(message => message.id === assistant.id)?.status).toBe('done');
  });
}));

test('without the carry option the dirty origin warning stays and local changes stay behind', () => withStoreDir(async dir => {
  await withDOM(async () => {
    const env = await createEnv(dir);
    await writeFile(`${env.repoDir}/note.md`, 'ubah-lokal\n');
    const a = env.chat();
    const b = env.chat();
    await env.features.queue.submit(a, { prompt: 'utama' });
    await until(() => env.agent.runs.length === 1, 'first run');
    await env.features.submit(b, { prompt: 'paralel' });
    await until(() => env.agent.runs.length === 2, 'worktree run');
    const worktreePath = requireItem(env.agent.runs, entry => entry.options.prompt.startsWith('paralel\n\nStasiunAI session: '), 'auto worktree run').options.cwd ?? '';
    expect(await env.platform.fs.readText(`${worktreePath}/note.md`)).toBe('awal\n');
    expect(requireLast(env.toasts, 'warning toast').message).toContain('tetap di folder asal');
    env.agent.runs[1]?.release([{ type: 'text', delta: 'ok b' }]);
    env.agent.runs[0]?.release([{ type: 'text', delta: 'ok a' }]);
    await until(() => !a.running && !b.running && !env.features.queue.all().length, 'idle');
  });
}));
