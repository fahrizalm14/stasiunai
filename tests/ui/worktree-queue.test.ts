import { expect, test } from 'bun:test';
import { realpath, writeFile } from 'node:fs/promises';
import { createNodePlatform } from '../../src/platform/node.js';
import { openStore } from '../../src/core/store/repo.js';
import { createConversationService } from '../../src/core/conversations.js';
import { worktreeName } from '../../src/core/worktree.js';
import { createConversation, createStore, type Conversation, type Project } from '../../src/ui/state.js';
import { createChatTurns } from '../../src/ui/turns.js';
import { createTaskFeatures, type TaskFeaturesDeps } from '../../src/ui/task-wiring.js';
import { HOLD_LABELS } from '../../src/ui/task-queue.js';
import { withStoreDir } from '../store/fixture.js';
import { requireAll, requireItem, requireLast, withDOM } from './dom-fixture.js';
import { chatMessage, partial } from './partial-fixtures.js';
import type { AgentEvent, AgentId } from '../../src/core/types.js';
import type { AgentOptions } from '../../src/core/agents/common.js';
import type { Platform } from '../../src/platform/contract.js';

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

/** A fake CLI whose turns finish when the test releases them. */
function controlledAgent() {
  const runs: { agent: AgentId; options: AgentOptions; release: (events?: AgentEvent[]) => void }[] = [];
  async function* startTurn(_platform: Platform, agent: AgentId, options: AgentOptions): AsyncGenerator<AgentEvent> {
    const gate = Promise.withResolvers<AgentEvent[]>();
    const run = { agent, options, release: (events: AgentEvent[] = []) => gate.resolve(events) };
    runs.push(run);
    yield { type: 'session', sessionId: options.sessionId ?? `session-${runs.length}` };
    const events = await gate.promise;
    yield* events;
    if (!events.some(event => event.type === 'done')) yield { type: 'done', status: options.signal?.aborted ? 'stopped' : 'success' };
  }
  return { runs, startTurn };
}

/** Real SQLite store, Git repo in a sandbox home, and the task features wired together. */
async function createEnv(dir: string, { policy = 'ask', gitRepo = true }: { policy?: 'ask' | 'auto'; gitRepo?: boolean } = {}) {
  const home = await realpath(dir);
  const platform: Platform = { ...nodePlatform, fs: { ...nodePlatform.fs, home: async () => home } };
  const repoDir = `${home}/repo`;
  await platform.fs.mkdirp(repoDir);
  if (gitRepo) {
    await git(platform, repoDir, 'init', '-q');
    await writeFile(`${repoDir}/note.md`, 'awal\n');
    await git(platform, repoDir, 'add', 'note.md');
    await git(platform, repoDir, 'commit', '-q', '-m', 'awal');
  }
  const repo = await openStore(platform, { dir: `${home}/store` });
  const chats = createConversationService(platform, repo);
  const store = createStore();
  store.state.platformMode = 'bridge';
  store.state.modelsByAgent.claude = [{ id: 'sonnet', label: 'Sonnet', efforts: ['medium'] }];
  const project = await repo.createProject({ name: 'Proyek', path: repoDir, worktreePolicy: policy });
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
  const chat = (cwd = repoDir, extra: Partial<Conversation> = {}) => {
    const conv = createConversation({
      cwd, projectId: project.id, activeModel: 'sonnet', activePermission: 'edit', ...extra,
    });
    store.state.conversations.push(conv);
    store.state.activeConversationId = conv.id;
    return conv;
  };
  return { home, platform, repoDir, repo, store, features, agent, toasts, chat };
}

function linkButton(strip: ParentNode, label: string) {
  return requireAll(strip, '.composer-queue-link').find(node => node.textContent === label);
}

function requireLinkButton(strip: ParentNode, label: string) {
  return requireItem(requireAll(strip, '.composer-queue-link'), node => node.textContent === label, `queue link "${label}"`);
}

function click(node: EventTarget) {
  node.dispatchEvent(Object.assign(new Event('click'), { stopPropagation() {} }));
}

test('a queued draft in a busy Git folder runs in a new worktree after one click and keeps its SQLite folder', () => withStoreDir(async dir => {
  await withDOM(async () => {
    const env = await createEnv(dir);
    const a = env.chat();
    const b = env.chat();
    await env.features.queue.submit(a, { prompt: 'utama' });
    await until(() => env.agent.runs.length === 1, 'first run');
    await env.features.submit(b, { prompt: 'paralel' });
    await until(() => env.features.queue.queued(b.id).length === 1, 'queued draft');
    expect(env.features.queue.holdReason(b)).toBe('folder');
    expect(env.agent.runs).toHaveLength(1);

    env.features.render(b);
    await until(() => Boolean(b.gitBase), 'git inspection');
    env.features.render(b);
    const strip = env.features.queueStrip.el;
    expect(strip.textContent).toContain('Folder ini sedang dipakai chat lain.');
    expect(Boolean(linkButton(strip, 'Tunggu'))).toBe(true);

    // Dirty origin is reported without moving uncommitted edits into the worktree.
    await env.platform.fs.writeText(`${env.repoDir}/note.md`, 'ubah lokal\n');
    click(requireLinkButton(strip, 'Jalankan di worktree baru'));
    await until(() => env.agent.runs.length === 2, 'worktree run');
    const secondRun = requireItem(env.agent.runs, (_r) => env.agent.runs[1] === _r, 'second run');
    const worktreePath = secondRun.options.cwd ?? '';
    expect(worktreePath.startsWith(`${env.home}/.stasiunai/worktrees/`)).toBe(true);
    expect(secondRun.options.prompt.startsWith('paralel\n\nStasiunAI session:')).toBe(true);
    expect(b.worktree).toMatchObject({ path: worktreePath, repo: env.repoDir });
    expect(b.cwd).toBe(worktreePath);
    expect(a.cwd).toBe(env.repoDir);
    expect(await env.platform.fs.readText(`${worktreePath}/note.md`)).toBe('awal\n');
    expect(requireLast(env.toasts, 'dirty origin toast').message).toContain('belum di-commit');
    const [stored] = await env.repo.listQueue({ conversationId: b.id, statuses: ['running'] });
    expect(stored).toMatchObject({ prompt: 'paralel', cwd: worktreePath });
    expect(await env.repo.getConversation(b.id)).toMatchObject({ worktreePath });

    env.agent.runs[1]?.release([{ type: 'text', delta: 'ok b' }]);
    env.agent.runs[0]?.release([{ type: 'text', delta: 'ok a' }]);
    await until(() => !a.running && !b.running && !env.features.queue.all().length, 'idle');
    expect(env.agent.runs.filter(run => run.options.prompt.startsWith('paralel\n')).map(run => run.options.cwd)).toEqual([worktreePath]);
  });
}), 15_000);

test('Tunggu keeps the message queued in the origin folder until the folder is free', () => withStoreDir(async dir => {
  await withDOM(async () => {
    const env = await createEnv(dir);
    const a = env.chat();
    const b = env.chat();
    await env.features.queue.submit(a, { prompt: 'utama' });
    await until(() => env.agent.runs.length === 1, 'first run');
    await env.features.submit(b, { prompt: 'tunggu dulu' });
    await until(() => env.features.queue.queued(b.id).length === 1, 'queued draft');
    env.features.render(b);
    await until(() => Boolean(b.gitBase), 'git inspection');
    env.features.render(b);
    const strip = env.features.queueStrip.el;
    click(requireLinkButton(strip, 'Tunggu'));
    env.features.render(b);
    expect(strip.hidden).toBe(false);
    expect(strip.textContent).toContain(HOLD_LABELS.folder);
    expect(linkButton(strip, 'Jalankan di worktree baru')).toBeUndefined();
    expect(b.worktree).toBeUndefined();
    expect(b.cwd).toBe(env.repoDir);
    expect(await env.repo.listQueue({ conversationId: b.id, statuses: ['queued'] })).toMatchObject([
      { prompt: 'tunggu dulu', cwd: env.repoDir },
    ]);
    await Bun.sleep(20);
    expect(env.agent.runs).toHaveLength(1);

    env.agent.runs[0]?.release([{ type: 'text', delta: 'ok a' }]);
    await until(() => env.agent.runs.length === 2, 'run after folder frees');
    expect(env.agent.runs[1]?.options.cwd).toBe(env.repoDir);
    expect(env.agent.runs[1]?.options.prompt.startsWith('tunggu dulu\n\nStasiunAI session:')).toBe(true);
    env.agent.runs[1]?.release([{ type: 'text', delta: 'ok b' }]);
    await until(() => !a.running && !b.running && !env.features.queue.all().length, 'idle');
  });
}), 15_000);

test('a project with auto policy starts a draft in a worktree when another chat uses the folder', () => withStoreDir(async dir => {
  await withDOM(async () => {
    const env = await createEnv(dir, { policy: 'auto' });
    const a = env.chat();
    const b = env.chat();
    await env.features.queue.submit(a, { prompt: 'utama' });
    await until(() => env.agent.runs.length === 1, 'first run');
    await env.features.submit(b, { prompt: 'otomatis' });
    await until(() => env.agent.runs.length === 2, 'auto worktree run');
    const run = requireItem(env.agent.runs, entry => entry.options.prompt.startsWith('otomatis\n'), 'auto worktree run');
    const worktreePath = `${env.home}/.stasiunai/worktrees/${worktreeName(b.id, env.repoDir)}`;
    expect(run.options.cwd).toBe(worktreePath);
    expect(b.cwd).toBe(worktreePath);
    expect(b.worktree).toMatchObject({ path: worktreePath, repo: env.repoDir });
    expect(env.toasts.some(item => item.message.includes('worktree baru'))).toBe(true);
    const [stored] = await env.repo.listQueue({ conversationId: b.id, statuses: ['running'] });
    expect(stored).toMatchObject({ prompt: 'otomatis', cwd: worktreePath });
    expect(await env.repo.getConversation(b.id)).toMatchObject({ worktreePath });

    env.agent.runs[1]?.release([{ type: 'text', delta: 'ok b' }]);
    env.agent.runs[0]?.release([{ type: 'text', delta: 'ok a' }]);
    await until(() => !a.running && !b.running && !env.features.queue.all().length, 'idle');
  });
}), 15_000);

test('auto policy keeps the folder lock outside Git and for chats that already have a session', () => withStoreDir(async dir => {
  await withDOM(async () => {
    const env = await createEnv(dir, { policy: 'auto' });
    const plain = `${env.home}/plain`;
    await env.platform.fs.mkdirp(plain);
    const realRun = env.platform.proc.run.bind(env.platform.proc);
    // Keep the plain folder outside Git even though test temp folders live inside this repository.
    env.platform.proc.run = (cmd, args, opts) => (opts?.cwd === plain || opts?.cwd?.startsWith(`${plain}/`)
      ? Promise.resolve({ code: 128, stdout: '', stderr: 'fatal: not a git repository', truncated: false, signal: null })
      : realRun(cmd, args, opts));
    const runner = env.chat(plain);
    const waiting = env.chat(plain);
    await env.features.queue.submit(runner, { prompt: 'pertama' });
    await until(() => env.agent.runs.length === 1, 'first run');
    await env.features.submit(waiting, { prompt: 'kedua' });
    await until(() => env.features.queue.queued(waiting.id).length === 1, 'queued plain');
    expect(env.features.queue.holdReason(waiting)).toBe('folder');
    expect(waiting.worktree).toBeUndefined();
    expect(env.toasts.every(item => item.tone !== 'error')).toBe(true);
    await Bun.sleep(20);
    expect(env.agent.runs).toHaveLength(1);
    env.agent.runs[0]?.release([{ type: 'text', delta: 'ok' }]);
    await until(() => env.agent.runs.length === 2, 'plain folder run');
    expect(env.agent.runs[1]?.options.cwd).toBe(plain);
    env.agent.runs[1]?.release([{ type: 'text', delta: 'ok' }]);
    await until(() => !runner.running && !waiting.running, 'plain idle');

    const repoRun = env.chat();
    const withHistory = env.chat(env.repoDir, { messages: [chatMessage({ id: 'm1', role: 'user', text: 'lama' })] });
    await env.features.queue.submit(repoRun, { prompt: 'utama lagi' });
    await until(() => env.agent.runs.length === 3, 'repo run');
    await env.features.submit(withHistory, { prompt: 'lanjutan' });
    await until(() => env.features.queue.queued(withHistory.id).length === 1, 'queued history');
    env.features.render(withHistory);
    await until(() => Boolean(withHistory.gitBase), 'git inspection');
    env.features.render(withHistory);
    const strip = env.features.queueStrip.el;
    expect(strip.textContent).toContain(HOLD_LABELS.folder);
    expect(linkButton(strip, 'Jalankan di worktree baru')).toBeUndefined();
    expect(withHistory.worktree).toBeUndefined();
    env.agent.runs[2]?.release([{ type: 'text', delta: 'ok' }]);
    await until(() => env.agent.runs.length === 4, 'history run after folder frees');
    expect(env.agent.runs[3]?.options.cwd).toBe(env.repoDir);
    env.agent.runs[3]?.release([{ type: 'text', delta: 'ok' }]);
    await until(() => !repoRun.running && !withHistory.running, 'repo idle');
  });
}), 15_000);

test('a failed queue retarget rolls the new worktree back and leaves the message held', () => withStoreDir(async dir => {
  await withDOM(async () => {
    const env = await createEnv(dir);
    const a = env.chat();
    const b = env.chat();
    await env.features.queue.submit(a, { prompt: 'utama' });
    await until(() => env.agent.runs.length === 1, 'first run');
    await env.features.submit(b, { prompt: 'gagal pindah' });
    await until(() => env.features.queue.queued(b.id).length === 1, 'queued draft');
    env.features.render(b);
    await until(() => Boolean(b.gitBase), 'git inspection');
    env.features.render(b);
    const realRetarget = env.repo.retargetQueued.bind(env.repo);
    env.repo.retargetQueued = async () => { throw new Error('SQLite penuh'); };
    click(requireLinkButton(env.features.queueStrip.el, 'Jalankan di worktree baru'));
    await until(() => env.toasts.some(item => item.message.includes('SQLite penuh')), 'failure toast');
    const worktreePath = `${env.home}/.stasiunai/worktrees/${worktreeName(b.id, env.repoDir)}`;
    expect(await env.platform.fs.exists(worktreePath)).toBe(false);
    expect(b.worktree).toBeUndefined();
    expect(b.cwd).toBe(env.repoDir);
    expect(await env.repo.getConversation(b.id)).toMatchObject({ worktreePath: null });
    expect(await env.repo.listQueue({ conversationId: b.id, statuses: ['queued'] })).toMatchObject([
      { prompt: 'gagal pindah', cwd: env.repoDir },
    ]);
    expect(env.agent.runs).toHaveLength(1);

    // After SQLite recovers, the same queued message can still move to a worktree and run.
    env.repo.retargetQueued = realRetarget;
    env.features.render(b);
    click(requireLinkButton(env.features.queueStrip.el, 'Jalankan di worktree baru'));
    await until(() => env.agent.runs.length === 2, 'retry run');
    expect(env.agent.runs[1]?.options.cwd).toBe(worktreePath);
    expect(b.cwd).toBe(worktreePath);
    env.agent.runs[1]?.release([{ type: 'text', delta: 'ok b' }]);
    env.agent.runs[0]?.release([{ type: 'text', delta: 'ok a' }]);
    await until(() => !a.running && !b.running && !env.features.queue.all().length, 'idle');
  });
}), 15_000);
