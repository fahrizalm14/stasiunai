import { describe, expect, test } from 'bun:test';
import { mkdir, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import type { AgentOptions } from '../../src/core/agents/common.js';
import { createConversationService } from '../../src/core/conversations.js';
import { openStore } from '../../src/core/store/repo.js';
import type { AgentEvent, AgentId } from '../../src/core/types.js';
import type { Platform } from '../../src/platform/contract.js';
import { createNodePlatform } from '../../src/platform/node.js';
import { createConversation, createStore, type PermissionPreset } from '../../src/ui/state.js';
import { createTaskQueue } from '../../src/ui/task-queue.js';
import { createChatTurns } from '../../src/ui/turns.js';
import { withStoreDir } from '../store/fixture.js';
import { makePartialPlatform } from './editor-platform-fixture.js';

const nodePlatform = createNodePlatform();

interface ControlledRun {
  agent: AgentId;
  options: AgentOptions;
  release: (events?: AgentEvent[]) => void;
}

function controlledAgent() {
  const runs: ControlledRun[] = [];
  async function* startTurn(_platform: Platform, agent: AgentId, options: AgentOptions): AsyncGenerator<AgentEvent> {
    const gate = Promise.withResolvers<AgentEvent[]>();
    const run: ControlledRun = { agent, options, release: (events = []) => gate.resolve(events) };
    runs.push(run);
    yield { type: 'session', sessionId: options.sessionId ?? `session-${runs.length}` };
    const events = await gate.promise;
    yield* events;
    if (!events.some(event => event.type === 'done')) {
      yield { type: 'done', status: options.signal?.aborted ? 'stopped' : 'success' };
    }
  }
  return { runs, startTurn };
}

const until = async (check: () => unknown, label = 'condition') => {
  const deadline = Date.now() + 3_000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await Bun.sleep(5);
  }
};

async function createEnv(dir: string, workspaceMode = false) {
  const platform = createNodePlatform();
  platform.fs.home = async () => dir;
  const repo = await openStore(platform, { dir });
  const chats = createConversationService(platform, repo);
  const store = createStore();
  store.state.platformMode = 'bridge';
  store.state.modelsByAgent.claude = [{ id: 'sonnet', label: 'Sonnet', efforts: ['medium'] }];
  store.state.modelsByAgent.codex = [{ id: 'gpt-5', label: 'GPT-5', efforts: ['medium'] }];
  store.state.modelsByAgent.agy = [{ id: 'gemini-pro', label: 'Gemini Pro', efforts: ['medium'] }];
  const agent = controlledAgent();
  const toasts: string[] = [];
  let queue: ReturnType<typeof createTaskQueue>;
  const turns = createChatTurns({
    store,
    getExtensionRepo: () => workspaceMode ? repo : null,
    getPlatform: () => workspaceMode ? platform : makePartialPlatform({
      kind: 'bridge',
      fs: {
        ...nodePlatform.fs,
        exists: (path: string) => nodePlatform.fs.exists(path),
      },
    }),
    getChats: () => chats,
    startTurn: agent.startTurn,
    scheduleFrame: queueMicrotask,
    getPermissionEnv: () => ({ platformKind: 'bridge', accessState: 'granted' }),
    alignModel: (conv) => {
      conv.activeModel = store.state.modelsByAgent[conv.activeAgent]?.[0]?.id ?? '';
    },
    notify: (message) => { toasts.push(message); },
    onTurnSettled: (conv, _agent, message, info) => queue.onSettled(conv, message, info),
  });
  queue = createTaskQueue({ store, turns, getRepo: () => repo, getChats: () => chats });

  const makeChat = (opts: {
    cwd: string;
    additionalDirs?: string[];
    projectId?: string | null;
    permission?: PermissionPreset;
  }) => {
    const conv = createConversation({
      cwd: opts.cwd,
      additionalDirs: opts.additionalDirs ?? [],
      projectId: opts.projectId ?? null,
      activeModel: 'sonnet',
      activePermission: opts.permission ?? 'edit',
    });
    store.state.conversations.push(conv);
    return conv;
  };
  return { repo, chats, store, turns, queue, agent, toasts, makeChat };
}

describe('multi-folder queue reservation and cross-project locking', () => {
  test('blocks overlapping folder across different projects and starts only after full release', () => withStoreDir(async (dir) => {
    const root = await realpath(dir);
    const web = join(root, 'web');
    const shared = join(root, 'shared');
    const mobile = join(root, 'mobile');
    await Promise.all([mkdir(web), mkdir(shared), mkdir(mobile)]);

    const { repo, queue, turns, agent, makeChat } = await createEnv(dir);
    const projA = await repo.createProject({ name: 'Proj A', path: web });
    const projB = await repo.createProject({ name: 'Proj B', path: mobile });
    const chatA = makeChat({ projectId: projA!.id, cwd: web, additionalDirs: [shared] });
    const chatB = makeChat({ projectId: projB!.id, cwd: mobile, additionalDirs: [shared] });
    const probe = makeChat({ cwd: '/probe-unused' });

    await queue.submit(chatA, { prompt: 'Task A' });
    await until(() => agent.runs.length === 1, 'chatA started');
    expect(agent.runs[0].options.cwd).toBe(web);
    expect(agent.runs[0].options.additionalDirs).toEqual([shared]);
    expect(agent.runs[0].options.protectWrites).toBe(false);
    expect(turns.folderOwner(probe, shared, [])).toBe(chatA);
    expect(turns.folderOwner(probe, web, [])).toBe(chatA);

    // Chat B in a different project overlaps on `shared` -> must be queued, never started partially.
    expect(queue.folderConflict(chatB)).toBe(chatA);
    await queue.submit(chatB, { prompt: 'Task B' });
    await Bun.sleep(20);
    expect(agent.runs.length).toBe(1);
    expect(turns.folderOwner(probe, mobile, [])).toBeNull();

    // Release Chat A -> both `web` and `shared` are released, then Chat B starts atomically.
    agent.runs[0].release([{ type: 'text', delta: 'Done A' }]);
    await until(() => agent.runs.length === 2, 'chatB started after chatA finished');
    expect(agent.runs[1].options.cwd).toBe(mobile);
    expect(agent.runs[1].options.additionalDirs).toEqual([shared]);
    expect(turns.folderOwner(probe, web, [])).toBeNull();
    expect(turns.folderOwner(probe, mobile, [])).toBe(chatB);
    expect(turns.folderOwner(probe, shared, [])).toBe(chatB);

    agent.runs[1].release([{ type: 'text', delta: 'Done B' }]);
    await until(() => !turns.folderOwner(probe, shared, []), 'chatB released all folders');
    expect(turns.folderOwner(probe, mobile, [])).toBeNull();
  }));

  test('releases all reserved folders when a multi-folder turn fails', () => withStoreDir(async (dir) => {
    const root = await realpath(dir);
    const web = join(root, 'web');
    const api = join(root, 'api');
    await Promise.all([mkdir(web), mkdir(api)]);

    const { queue, turns, agent, makeChat } = await createEnv(dir);
    const chat = makeChat({ cwd: web, additionalDirs: [api] });
    const probe = makeChat({ cwd: '/probe-unused' });
    await queue.submit(chat, { prompt: 'Will fail' });
    await until(() => agent.runs.length === 1, 'turn started');
    expect(turns.folderOwner(probe, api, [])).toBe(chat);

    agent.runs[0].release([{ type: 'error', code: 'turn_failed', message: 'boom' }, { type: 'done', status: 'error' }]);
    await until(() => !turns.folderOwner(probe, web, []), 'released on error');
    expect(turns.folderOwner(probe, api, [])).toBeNull();
  }));

  test('keeps multi-folder scope on agent switch (continueWith)', () => withStoreDir(async (dir) => {
    const root = await realpath(dir);
    const web = join(root, 'web');
    const api = join(root, 'api');
    await Promise.all([mkdir(web), mkdir(api)]);

    const { store, turns, agent, toasts, makeChat } = await createEnv(dir);
    const conv = makeChat({ cwd: web, additionalDirs: [api], permission: 'edit' });
    const probe = makeChat({ cwd: '/probe-unused' });
    store.state.activeConversationId = conv.id;

    // Seed a completed assistant message with retryContext so continueWith can attempt an agent handoff.
    conv.messages.push(
      { id: 'm-user', role: 'user', text: 'Halo', createdAt: Date.now() },
      {
        id: 'm-asst',
        role: 'assistant',
        agent: 'claude',
        text: 'Siap',
        status: 'done',
        createdAt: Date.now(),
        retryContext: { agent: 'claude', prompt: 'Halo', files: [], cwd: web, additionalDirs: [api], permission: 'edit' },
      },
    );

    expect(await turns.continueWith('codex', 'm-asst')).toBe(true);
    await until(() => agent.runs.length === 1, 'continueWith started');
    expect(agent.runs[0].agent).toBe('codex');
    expect(agent.runs[0].options.additionalDirs).toEqual([api]);
    expect(agent.runs[0].options.protectWrites).toBe(false);
    agent.runs[0].release([{ type: 'text', delta: 'Continued' }]);
    await until(() => !turns.folderOwner(probe, web, []), 'released');
  }));

  test('restored queue row hydrates additionalDirs from persisted conversation after restart', () => withStoreDir(async (dir) => {
    const root = await realpath(dir);
    const web = join(root, 'web');
    const api = join(root, 'api');
    await Promise.all([mkdir(web), mkdir(api)]);

    const { repo, store, queue, turns, agent, makeChat } = await createEnv(dir);
    const project = await repo.createProject({ name: 'Multi', path: web });
    expect(project).not.toBeNull();
    const fApiId = await repo.addProjectFolder(project!.id, api);
    const folders = await repo.listProjectFolders(project!.id);
    const fWeb = folders.find(f => f.primary);
    expect(fWeb).toBeDefined();

    const conv = makeChat({ projectId: project!.id, cwd: web, additionalDirs: [api] });
    const probe = makeChat({ cwd: '/probe-unused' });
    await repo.createConversation({
      id: conv.id,
      title: 'Restored',
      projectId: project!.id,
    });
    await repo.selectChatFolders(conv.id, [fWeb!.id, fApiId]);

    // Enqueue a row whose saved context lacks additionalDirs (simulating older/restarted row)
    // and verify pump hydrates additionalDirs from the conversation.
    await repo.enqueueTurn({
      conversationId: conv.id,
      prompt: 'Resume after restart',
      agent: 'claude',
      model: 'sonnet',
      permission: 'edit',
      cwd: web,
    });

    await queue.restore();
    await queue.resume(conv.id);
    await until(() => agent.runs.length === 1, 'restored task ran');
    expect(agent.runs[0].options.cwd).toBe(web);
    expect(agent.runs[0].options.additionalDirs).toEqual([api]);
    expect(agent.runs[0].options.protectWrites).toBe(false);
    agent.runs[0].release([{ type: 'text', delta: 'Done' }]);
    await until(() => !turns.folderOwner(probe, api, []), 'released after restart');
    expect(store.state.conversations.length).toBeGreaterThan(0);
  }));
});

test('runs a queued project turn from the workspace with all linked folders', () => withStoreDir(async dir => {
  const root = await realpath(dir);
  const web = join(root, 'web');
  const api = join(root, 'api');
  await Promise.all([mkdir(web), mkdir(api)]);
  const { repo, queue, agent, makeChat } = await createEnv(root, true);
  const project = (await repo.createProject({ name: 'Project', additionalFolders: [web, api] }))!;
  const cwd = `${project.internalPath}/workspace`;
  const conv = makeChat({ projectId: project.id, cwd, additionalDirs: [web, api] });
  await repo.createConversation({ id: conv.id, projectId: project.id });
  conv.persisted = true;
  await repo.selectChatFolders(conv.id, (await repo.listProjectFolders(project.id)).map(folder => folder.id));
  await queue.submit(conv, { prompt: 'inspect both folders' });
  await until(() => agent.runs.length === 1, 'workspace turn started');
  expect(agent.runs[0].options.cwd).toBe(cwd);
  expect(agent.runs[0].options.additionalDirs).toEqual([web, api]);
  agent.runs[0].release([{ type: 'text', delta: 'Done' }]);
  await until(() => !conv.running);
}), 20000);
