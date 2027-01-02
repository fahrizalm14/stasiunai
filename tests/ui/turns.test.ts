import { promptEstimates } from '../../src/ui/prompt-estimate.js';
import { expect, spyOn, test } from 'bun:test';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { CATALOG_HEADER, SELECTED_SKILL_HEADER } from '../../src/core/extensions.js';
import { APP_NOTE } from '../../src/core/memory/prefix.js';
import { createNodePlatform } from '../../src/platform/node.js';
import { planStep } from '../../src/core/plans.js';
import { requireElement, withDOM } from './dom-fixture.js';
import { agentStep, chatMessage, conversationFixture, partial, recordedStep, storedRow } from './partial-fixtures.js';
import { makePartialPlatform } from './editor-platform-fixture.js';
import { createMessageTimeline } from '../../src/ui/message-timeline.js';
import { createPlanTab } from '../../src/ui/panel-plan.js';
import { mapStoredMessage } from '../../src/ui/stored-chat.js';
import {
  createStore,
  type AgentStep,
  type AppState,
  type ChatMessage,
  type PermissionPreset,
  type TurnUpdate,
} from '../../src/ui/state.js';
import { createChatTurns, type TurnDeps } from '../../src/ui/turns.js';
import { loadAgentModels } from '../../src/ui/agents.js';
import { runDemoAgent } from '../../src/ui/demo.js';
import { createFakePlatform } from '../../src/platform/fake.js';
import { createHandoffService } from '../../src/core/handoff.js';
import type { AgentOptions } from '../../src/core/agents/common.js';
import type { Model } from '../../src/core/agents/models.js';
import type { SettingsRepo } from '../../src/core/chat-extensions.js';
import type { Handoff, HandoffInput } from '../../src/core/store/handoffs.js';
import type { AgentEvent, AgentId, RecordedStep, StepEvent } from '../../src/core/types.js';
import type { Platform } from '../../src/platform/contract.js';

type ChatRepo = NonNullable<ReturnType<NonNullable<TurnDeps['getChats']>>>;
type DoneStatus = Extract<AgentEvent, { type: 'done' }>['status'];
type StartTurnResult = AsyncIterable<AgentEvent> | Iterable<AgentEvent> | Promise<Iterable<AgentEvent>>;
type TestStartTurn = (
  platform: Platform,
  agent: AgentId,
  params: AgentOptions,
  isDemo?: boolean,
) => StartTurnResult;

const syncStartTurn = (fn: TestStartTurn): TurnDeps['startTurn'] => fn as unknown as TurnDeps['startTurn'];
// Keep { kind: 'bridge' } minimal: turns.ts branches on typeof platform.fs?.home === 'function'.
const bridgePlatform = () => partial<Platform>({ kind: 'bridge' });
const requireLast = <T>(items: readonly T[], label: string): T => {
  const item = items.at(-1);
  if (item === undefined) throw new Error(`Missing last ${label}`);
  return item;
};
const requireTodos = (step: AgentStep | RecordedStep) => {
  if (!step.info?.todos) throw new Error('Expected step.info.todos');
  return step.info.todos;
};

function setup(
  startTurn: TestStartTurn,
  scheduleFrame: (callback: () => void) => unknown = queueMicrotask,
  getExtensionRepo: () => SettingsRepo | null = () => null,
  deviceContext?: TurnDeps['deviceContext'],
) {
  const store = createStore();
  store.state.platformMode = 'bridge';
  store.state.modelsByAgent.claude = [{ id: 'sonnet', label: 'Sonnet', efforts: ['medium'] }];
  const platform = bridgePlatform();
  const turns = createChatTurns({
    store, startTurn: syncStartTurn(startTurn), getPlatform: () => platform, scheduleFrame, getExtensionRepo, deviceContext,
  });
  const conv = store.getActiveConversation();
  conv.activeModel = 'sonnet';
  function idle() {
    if (!conv.running) return Promise.resolve();
    return new Promise<void>(resolve => {
      const unsubscribe = store.subscribe(() => {
        if (conv.running) return;
        unsubscribe();
        resolve();
      });
    });
  }
  return { turns, store, conv, idle };
}

test('a broken UI subscriber leaves other views able to receive turn updates', () => {
  const store = createStore();
  const log = spyOn(console, 'error').mockImplementation(() => {});
  const received: (TurnUpdate | undefined)[] = [];
  const update = { conversation: store.getActiveConversation(), stepsChanged: true };
  store.subscribe(() => { throw new Error('render failed'); });
  store.subscribe(value => received.push(value));
  try {
    expect(() => store.notify(update)).not.toThrow();
    expect(received).toEqual([update]);
    expect(log).toHaveBeenCalledTimes(1);
  } finally {
    log.mockRestore();
  }
});

test('streaming batches message updates and flags changed steps for the panel', async () => {
  const frames: (() => void)[] = [];
  const textReady = Promise.withResolvers<void>();
  const stepsReady = Promise.withResolvers<void>();
  const nextBatch = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const { turns, store, conv, idle } = setup(async function* () {
    yield { type: 'session', sessionId: 'stream-session' };
    yield { type: 'text', delta: 'one' };
    yield { type: 'text', delta: ' two' };
    textReady.resolve();
    await nextBatch.promise;
    yield { type: 'step', kind: 'plan', title: 'Plan', detail: '', state: 'running' };
    yield { type: 'text', delta: ' three' };
    stepsReady.resolve();
    await finish.promise;
    yield { type: 'done', status: 'success' };
  }, frame => frames.push(frame));
  const updates: (TurnUpdate | undefined)[] = [];
  const unsubscribe = store.subscribe(update => updates.push(update));
  expect(turns.send('stream')).toBe(true);
  await textReady.promise;
  expect(updates).toEqual([undefined]);
  expect(frames).toHaveLength(1);
  frames.shift()?.();
  expect(updates[1]).toMatchObject({ conversation: conv, message: conv.messages.at(-1), stepsChanged: false });
  expect(updates[1]?.message?.text).toBe('one two');

  nextBatch.resolve();
  await stepsReady.promise;
  expect(frames).toHaveLength(1);
  frames.shift()?.();
  expect(updates[2]?.stepsChanged).toBe(true);
  expect(updates[2]?.planChanged).toBe(true);
  expect(updates[2]?.artifactsChanged).toBe(false);
  expect(updates[2]?.message?.text).toBe('one two three');

  finish.resolve();
  await idle();
  expect(updates.at(-1)).toBeUndefined();
  unsubscribe();
});

test('publishes a streamed fallback checklist after a plain plan step', async () => {
  const finish = Promise.withResolvers<void>();
  const seen = Promise.withResolvers<TurnUpdate>();
  const { turns, conv, store, idle } = setup(async function* () {
    yield { type: 'step', kind: 'plan', title: 'Rencana mode baca', detail: 'Periksa kode', state: 'running' };
    yield { type: 'text', delta: '`'.repeat(3) + 'stasiunai-plan\n- [~] Periksa\n' };
    yield { type: 'text', delta: '`'.repeat(3) + 'Mulai memeriksa.' };
    await finish.promise;
    yield { type: 'done', status: 'success' };
  });
  const unsubscribe = store.subscribe(update => {
    if (update?.planChanged && update.message?.steps?.some(step => step.info?.op === 'todo')) seen.resolve(update);
  });
  expect(turns.send('Buat rencana')).toBe(true);
  const update = await seen.promise;
  expect(conv.running).toBe(true);
  const steps = update.message?.steps ?? [];
  expect(requireLast(steps, 'step').info).toMatchObject({ todos: [{ text: 'Periksa', status: 'in_progress' }] });
  expect(update.artifactsChanged).toBe(false);
  finish.resolve();
  await idle();
  unsubscribe();
});

test('matching streamed blocks update native task status in place and survive reopening', async () => {
  const snapshots: AgentStep[] = [];
  const { turns, conv, idle } = setup(async function* () {
    yield planStep([{ taskId: '7', text: 'Baca', status: 'in_progress' },
      { taskId: '8', text: 'Uji', status: 'pending' }], 'session') as StepEvent;
    const snapshot = () => {
      const step = requireLast(conv.messages, 'assistant message').steps?.[0];
      if (!step) throw new Error('Missing plan step');
      snapshots.push(structuredClone(step));
    };
    snapshot();
    yield { type: 'text', delta: '```stasiunai-plan\n- [x] Baca\n' };
    snapshot();
    yield { type: 'text', delta: '- [x] Contoh\n```\n' };
    snapshot();
    yield { type: 'text', delta: '```stasiunai-plan\n- [x] Baca\n- [~] U' };
    yield { type: 'text', delta: 'ji\n```\n' };
    snapshot();
    yield { type: 'text', delta: '```stasiunai-plan\n- [x] Baca\n- [x] Uji\n```\nSelesai.' };
    yield { type: 'done', status: 'success' };
  });
  turns.send('Uji rencana');
  await idle();
  expect(snapshots[1]).toEqual(snapshots[0]);
  expect(snapshots[2]).toEqual(snapshots[0]);
  expect(requireTodos(snapshots[3]).map(item => item.status)).toEqual(['completed', 'in_progress']);
  const reopened = mapStoredMessage(storedRow(JSON.parse(JSON.stringify(requireLast(conv.messages, 'assistant message')))));
  expect(reopened.steps).toHaveLength(1);
  const [plan] = reopened.steps ?? [];
  if (!plan) throw new Error('Missing reopened plan step');
  expect(plan.id).toBe(snapshots[0].id);
  expect(plan.info?.planSessionId).toBe('session');
  expect(plan.info?.todos).toEqual([
    { taskId: '7', text: 'Baca', status: 'completed' },
    { taskId: '8', text: 'Uji', status: 'completed' },
  ]);
  expect(JSON.parse(plan.detail).todos).toEqual(plan.info?.todos);
  await withDOM(root => {
    const timeline = createMessageTimeline();
    const panel = createPlanTab(root);
    for (const [index, step] of [snapshots[0], snapshots[3], plan].entries()) {
      const live = index < 2;
      timeline.update(live ? '' : (reopened.text ?? ''), [step], live);
      panel.render(conversationFixture({ id: 'chat', messages: [{ status: live ? 'streaming' : 'done', steps: [step] }] }));
      expect(requireElement(timeline.el, '.todo-card-title').textContent).toBe(`Rencana · ${index}/2 selesai`);
      expect(root.querySelectorAll('.plan-item').filter(row => row.className.includes('is-done'))).toHaveLength(index);
    }
    timeline.cleanup();
  });
});

test('a stopped fallback update retains the remaining tasks and step identity', async () => {
  const snapshots: AgentStep[] = [];
  const { turns, conv, idle } = setup(async function* () {
    yield { type: 'text', delta: '```stasiunai-plan\n- [~] A\n- [ ] B\n- [ ] C\n```\n' };
    const first = requireLast(conv.messages, 'assistant message').steps?.[0];
    if (!first) throw new Error('Missing first fallback step');
    snapshots.push(structuredClone(first));
    yield { type: 'text', delta: '```stasiunai-plan\n- [x] A\n- [~] B\n- [ ]' };
    const second = requireLast(conv.messages, 'assistant message').steps?.[0];
    if (!second) throw new Error('Missing second fallback step');
    snapshots.push(structuredClone(second));
    yield { type: 'done', status: 'stopped' };
  });
  turns.send('Perbarui rencana');
  await idle();
  const steps = requireLast(conv.messages, 'assistant message').steps ?? [];
  expect(steps).toHaveLength(1);
  for (const step of [snapshots[1], steps[0]]) {
    expect(step.id).toBe(snapshots[0].id);
    expect(step.info?.todos).toEqual([
      { text: 'A', status: 'completed' },
      { text: 'B', status: 'in_progress' },
      { text: 'C', status: 'pending' },
    ]);
    expect(JSON.parse(step.detail).todos).toEqual(step.info?.todos);
  }
});

test('a successful turn saves the last checkbox even without a closing fence or newline', async () => {
  const { turns, conv, idle } = setup(async function* () {
    yield { type: 'text', delta: '~~~~stasiunai-plan\n- [~] Baca\n- [ ] Uji\n~~~~' };
    yield { type: 'text', delta: '~~~ stasiunai-plan\n- [x] Baca\n- [x] Uji' };
    yield { type: 'done', status: 'success' };
  });
  turns.send('Uji pembaruan rencana');
  await idle();
  const reopened = mapStoredMessage(storedRow(JSON.parse(JSON.stringify(requireLast(conv.messages, 'assistant message')))));
  expect(reopened.steps).toHaveLength(1);
  const [step] = reopened.steps ?? [];
  if (!step) throw new Error('Missing reopened step');
  expect(requireTodos(step).map(item => item.status)).toEqual(['completed', 'completed']);
  await withDOM(root => {
    const timeline = createMessageTimeline();
    const panel = createPlanTab(root);
    timeline.update(reopened.text ?? '', reopened.steps ?? []);
    panel.render(conversationFixture({ id: 'chat', messages: [reopened] }));
    expect(requireElement(timeline.el, '.todo-card-title').textContent).toBe('Rencana · 2/2 selesai');
    expect(timeline.el.querySelector('.markdown-host')).toBeNull();
    expect(root.querySelectorAll('.plan-item').filter(row => row.className.includes('is-done'))).toHaveLength(2);
    timeline.cleanup();
  });
});

test('a saved chat recovers completion from its later textual update', () => {
  const text = 'Awal.\n~~~~stasiunai-plan\n- [x] Baca\n- [x] Uji\n~~~~';
  const base = planStep([{ taskId: '1', text: 'Baca', status: 'completed' },
    { taskId: '2', text: 'Uji', status: 'pending' }], 'session');
  const step = recordedStep({
    ...(base as unknown as Omit<StepEvent, 'type'>),
    id: 'plan', state: 'done', textOffset: 'Awal.\n'.length,
  });
  const [reopened] = mapStoredMessage(storedRow({ status: 'done', text, steps: [step] })).steps ?? [];
  if (!reopened) throw new Error('Missing reopened plan step');
  expect(reopened.id).toBe(step.id);
  expect(reopened.info?.todos).toEqual([
    { taskId: '1', text: 'Baca', status: 'completed' },
    { taskId: '2', text: 'Uji', status: 'completed' },
  ]);
  expect(requireTodos(step)[1].status).toBe('pending');
});

test('a second send during pending startup cannot replace the running controller', async () => {
  const startup = Promise.withResolvers<AgentEvent[]>();
  const calls: AgentOptions[] = [];
  const { turns, conv, idle } = setup((_platform, _agent, options) => {
    calls.push(options);
    return startup.promise;
  });
  expect(turns.send('first')).toBe(true);
  expect(conv.running).toBe(true);
  expect(turns.send('duplicate')).toBe(false);
  expect(calls).toHaveLength(1);
  turns.stop();
  expect(calls[0].signal?.aborted).toBe(true);
  startup.resolve([{ type: 'done', status: 'stopped' }]);
  await idle();
  expect(conv.messages.map(msg => msg.role)).toEqual(['user', 'assistant']);
  expect(requireLast(conv.messages, 'assistant message').status).toBe('stopped');
});

test('finishing one conversation leaves another conversation stoppable', async () => {
  type PendingStream = PromiseWithResolvers<AgentEvent[]> & { signal?: AbortSignal };
  const starts = new Map<string, PendingStream>();
  const { turns, store, conv } = setup((_platform, _agent, { prompt, signal }) => {
    const stream = Promise.withResolvers<AgentEvent[]>();
    starts.set(prompt, { ...stream, signal });
    return stream.promise;
  });
  turns.send('first');
  const other = store.addConversation();
  // A different folder: two chats in one folder must not run together (issue #17).
  other.cwd = '/work/other';
  turns.send('other', 'other', [], other);
  const firstIdle = new Promise<void>(resolve => {
    const unsubscribe = store.subscribe(() => {
      if (conv.running) return;
      unsubscribe();
      resolve();
    });
  });
  starts.get('first')?.resolve([{ type: 'done', status: 'success' }]);
  await firstIdle;
  expect(other.running).toBe(true);
  turns.stop();
  expect(starts.get('other')?.signal?.aborted).toBe(true);
  const otherIdle = new Promise<void>(resolve => {
    const unsubscribe = store.subscribe(() => {
      if (other.running) return;
      unsubscribe();
      resolve();
    });
  });
  starts.get('other')?.resolve([{ type: 'done', status: 'stopped' }]);
  await otherIdle;
});

test('sends are locked while loading and until desktop access is granted', async () => {
  let sent = 0;
  const { turns, store, conv, idle } = setup(() => {
    sent++;
    return [{ type: 'session', sessionId: 'real' }, { type: 'done', status: 'success' }];
  });
  store.state.platformMode = 'loading';
  expect(turns.send('draft')).toBe(false);
  store.state.platformMode = 'desktop';
  const accessStates: AppState['accessState'][] = ['unknown', 'prompt', 'denied', 'unavailable'];
  for (const accessState of accessStates) {
    store.state.accessState = accessState;
    expect(turns.send('draft')).toBe(false);
  }
  expect(sent).toBe(0);
  expect(conv.sessions).toEqual({});
  store.state.accessState = 'granted';
  expect(turns.send('draft')).toBe(true);
  await idle();
  expect(conv.sessions).toEqual({ claude: 'real' });
});

test('switching A to B to A resumes the stored A session', async () => {
  const calls: [AgentId, string | undefined][] = [];
  const { conv, store, turns, idle } = setup((_platform, agent, { sessionId }) => {
    calls.push([agent, sessionId]);
    return [{ type: 'session', sessionId: sessionId ?? `${agent}-new` }, { type: 'done', status: 'success' }];
  });
  store.state.modelsByAgent.agy = [{ id: 'gemini-4-neon-medium', label: 'Gemini', efforts: ['medium'] }];
  const turnsPlan: [AgentId, string, string][] = [
    ['claude', 'sonnet', 'first'], ['agy', 'gemini-4-neon-medium', 'switch'], ['claude', 'sonnet', 'return'],
  ];
  for (const [agent, model, prompt] of turnsPlan) {
    Object.assign(conv, { activeAgent: agent, activeModel: model });
    expect(turns.send(prompt)).toBe(true);
    await idle();
  }
  expect(calls).toEqual([['claude', undefined], ['agy', undefined], ['claude', 'claude-new']]);
  expect(conv.sessions).toEqual({ claude: 'claude-new', agy: 'agy-new' });
  expect(conv.messages.filter(msg => msg.role === 'divider').map(msg => msg.toAgent)).toEqual(['agy', 'claude']);
});

test('retry reuses the failed turn context even after selections and session have changed', async () => {
  const calls: (Omit<AgentOptions, 'signal' | 'onInput' | 'onApproval' | 'onBackgroundStep'> & { agent: AgentId })[] = [];
  const { turns, conv, store, idle } = setup((_platform, agent, { signal, onInput, onApproval, onBackgroundStep, ...options }) => {
    calls.push({ agent, ...options });
    return [{ type: 'done', status: calls.length === 1 ? 'error' : 'success' }];
  });
  store.state.modelsByAgent.claude = [{ id: 'haiku', label: 'Haiku', efforts: ['low'] }];
  Object.assign(conv, { activeModel: 'haiku', activePermission: 'read-only', activeEffort: 'low', cwd: '/original' });
  conv.sessions.claude = 'original-session';
  turns.send('try this');
  await idle();
  const failed = requireLast(conv.messages, 'failed message');
  expect(failed.status).toBe('error');
  expect(failed.error?.message).toBeTruthy();
  Object.assign(conv, { activeAgent: 'codex', activePermission: 'full', activeEffort: 'max', cwd: '/different' });
  conv.sessions.claude = 'different-session';
  expect(turns.retry(failed.id)).toBe(true);
  await idle();
  expect(calls[1]).toEqual(calls[0]);
  expect(calls[1]).toMatchObject({
    agent: 'claude', cwd: '/original', permission: 'read-only',
    effort: 'low', model: 'haiku', sessionId: 'original-session',
  });
  expect(calls[1].prompt).toStartWith('try this\n\n');
  expect(calls[1].prompt).toContain('stasiunai-permission');
  expect(conv.messages.filter(msg => msg.role === 'user')).toHaveLength(1);
});

test('a failed catalog leaves a message unsent if the composer has no model', async () => {
  const host = makePartialPlatform({
    fs: { ...makePartialPlatform().fs, home: async () => '/test', exists: async () => true },
    proc: {
      ...makePartialPlatform().proc,
      run: async () => ({ code: 1, stdout: '', stderr: 'unavailable', signal: null, truncated: false }),
    },
  });
  await expect(loadAgentModels(host, 'agy')).rejects.toThrow('unavailable');
  const calls: AgentOptions[] = [];
  const { turns, store, conv } = setup((_platform, _agent, options) => {
    calls.push(options);
    return [{ type: 'done', status: 'success' }];
  });
  conv.activeAgent = 'agy';
  conv.activeModel = 'demo-model';
  store.state.modelErrors.agy = true;
  expect(turns.send('continue')).toBe(false);
  expect(calls).toEqual([]);
  expect(conv.messages).toEqual([]);
});

test('defaults use the CLI model or the named catalog entry regardless of order', async () => {
  const host = createFakePlatform({ files: {
    '~/.codex/config.toml': `# model = "ignored"\nmodel = 'custom-codex' # account default\n[profiles.other]\nmodel = "profile"`,
  } });
  const codex = await loadAgentModels(host, 'codex');
  expect(codex.defaultModel).toBe('custom-codex');
  expect(codex.models.find(model => model.id === 'custom-codex')?.efforts).toContain('low');
  const claude = await loadAgentModels(host, 'claude');
  expect(claude.models[0].id).toBe('fable');
  expect(claude.defaultModel).toBe('sonnet');

  const models = [
    'gemini-4-flash-medium  Flash (Medium)',
    'gemini-4-neon-low  Neon (Low)',
    'gemini-4-neon-medium  Neon (Medium)',
  ];
  host.proc.run = async () => ({ code: 0, stdout: models.join('\n'), stderr: '', signal: null, truncated: false });
  const agy = await loadAgentModels(host, 'agy');
  expect(agy.defaultModel).toBe('gemini-4-neon-medium');
  expect(agy.models.find(model => model.id === agy.defaultModel)?.variants?.medium).toBe('gemini-4-neon-medium');
  const missingMedium = createFakePlatform({ delay: 0 });
  expect((await loadAgentModels(missingMedium, 'agy')).defaultModel).toBe('');
  expect((await loadAgentModels(missingMedium, 'codex')).defaultModel).toBe('');
});

test('reloading models bypasses the cached catalog', async () => {
  const host = createFakePlatform({ delay: 0 });
  let output = 'gemini-old-low  Old';
  host.proc.run = async () => ({ code: 0, stdout: output, stderr: '', signal: null, truncated: false });
  await loadAgentModels(host, 'agy');
  output = 'gemini-new-low  New';
  expect((await loadAgentModels(host, 'agy')).models[0].id).toBe('gemini-old-low');
  expect((await loadAgentModels(host, 'agy', false, { refresh: true })).models[0].id).toBe('gemini-new-low');
});

test('demo emits the same terminal statuses as CLI adapters', async () => {
  const done = async (prompt: string, signal?: AbortSignal) => {
    let last: AgentEvent | undefined;
    for await (const event of runDemoAgent('claude', { prompt, signal })) last = event;
    return last;
  };
  expect(await done('hi')).toEqual({ type: 'done', status: 'success' });
  expect(await done('/error')).toEqual({ type: 'done', status: 'error' });
  expect(await done('hi', AbortSignal.abort())).toEqual({ type: 'done', status: 'stopped' });
});

test('running steps finalize when a turn ends and pathological auto-titles are capped', async () => {
  const { turns, conv, idle } = setup(() => [
    { type: 'step', kind: 'command', title: 'bun test', detail: '', state: 'running' },
    { type: 'done', status: 'stopped' },
  ]);
  const hugePrompt = 'a'.repeat(500);
  expect(turns.send(hugePrompt)).toBe(true);
  await idle();
  expect(conv.title.length).toBe(240);
  expect(requireLast(conv.messages, 'assistant message').steps?.[0].state).toBe('error');

  const ok = setup(() => [
    { type: 'step', kind: 'tool', title: 'Read', detail: '', state: 'running' },
    { type: 'done', status: 'success' },
  ]);
  expect(ok.turns.send('ok')).toBe(true);
  await ok.idle();
  expect(requireLast(ok.conv.messages, 'assistant message').steps?.[0].state).toBe('done');
});

test('agent receives the prepared prompt while history keeps what the user typed, and the divider gets the summary', async () => {
  const received: string[] = [];
  const store = createStore();
  store.state.platformMode = 'bridge';
  store.state.modelsByAgent.claude = [{ id: 'sonnet', label: 'Sonnet', efforts: ['medium'] }];
  const begun: string[] = [];
  const chats = {
    create: async () => ({ id: 'c1' }),
    beginTurn: async (input: { prompt: string }) => { begun.push(input.prompt); return {}; },
    recordEvent: async () => {},
  } as unknown as ChatRepo;
  const prepared: Parameters<NonNullable<TurnDeps['prepareContext']>>[0][] = [];
  const turns = createChatTurns({
    store, getChats: () => chats, getPlatform: bridgePlatform, scheduleFrame: queueMicrotask,
    startTurn: async function* (_platform, _agent, params) {
      received.push(params.prompt);
      yield { type: 'done', status: 'success' };
    },
    prepareContext: async input => {
      prepared.push(input);
      return { prompt: `KONTEKS\n${input.prompt}`, resume: false, handoff: { summary: 'Ringkas.' } };
    },
  });
  const conv = store.getActiveConversation();
  conv.activeModel = 'sonnet';
  conv.lastMessageAgent = 'codex';
  expect(turns.send('halo')).toBe(true);
  await new Promise<void>(resolve => {
    const off = store.subscribe(() => { if (!conv.running) { off(); resolve(); } });
  });
  expect(received).toHaveLength(1);
  expect(received[0].startsWith('KONTEKS\nhalo\n\nStasiunAI session:')).toBe(true);
  expect(received[0]).toContain('"agent":"Claude Code"');
  expect(begun).toEqual(['halo']);
  expect(prepared[0]).toMatchObject({ conversationId: 'c1', toAgent: 'claude', fromAgent: 'codex', prompt: 'halo' });
  expect(conv.messages.find(m => m.role === 'user')?.text).toBe('halo');
  expect(conv.messages.find(m => m.role === 'divider')?.summary).toBe('Ringkas.');
});

test('Stop cancels the active handoff summary and skips remaining chunks', async () => {
  const store = createStore();
  store.state.platformMode = 'bridge';
  store.state.modelsByAgent.claude = [{ id: 'sonnet', label: 'Sonnet', efforts: ['medium'] }];
  const firstChunk = Promise.withResolvers<AbortSignal | undefined>();
  const messages = Array.from({ length: 20 }, (_, index) => ({
    id: `m${index}`, role: 'user', text: 'Konteks percakapan. '.repeat(60),
  }));
  let attempts = 0;
  let handoffs = 0;
  let starts = 0;
  const handoff = createHandoffService({
    store: {
      listMessages: async () => messages,
      getLastAgentSession: async () => null,
      getLatestHandoff: async () => null,
      addHandoff: async (entry: HandoffInput) => { handoffs += 1; return partial<Handoff>(entry); },
    },
    async runTask(_prompt, signal) {
      attempts += 1;
      firstChunk.resolve(signal);
      if (signal) await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
      return 'Ringkasan.';
    },
  });
  const chats = {
    create: async () => ({ id: 'c1' }), beginTurn: async () => ({}), recordEvent: async () => {},
  } as unknown as ChatRepo;
  const settled = Promise.withResolvers<void>();
  const turns = createChatTurns({
    store, getChats: () => chats, getPlatform: bridgePlatform, scheduleFrame: queueMicrotask,
    // PrepareResult.handoff allows null, while TurnDeps' PreparedContext.handoff is optional without null.
    prepareContext: input => handoff.prepare(input) as unknown as ReturnType<NonNullable<TurnDeps['prepareContext']>>,
    onTurnSettled: () => settled.resolve(),
    startTurn: syncStartTurn(() => { starts += 1; return []; }),
  });
  const conv = store.getActiveConversation();
  conv.lastMessageAgent = 'codex';
  conv.activeModel = 'sonnet';
  expect(turns.send('lanjut')).toBe(true);
  const signal = await firstChunk.promise;
  turns.stop(conv);
  await settled.promise;
  expect(signal?.aborted).toBe(true);
  expect(requireLast(conv.messages, 'assistant message').status).toBe('stopped');
  expect({ attempts, handoffs, starts }).toEqual({ attempts: 1, handoffs: 0, starts: 0 });
});

test('quota continuation stays with the originating chat while models are loading', async () => {
  const store = createStore();
  store.state.platformMode = 'bridge';
  store.state.modelsByAgent.codex = [partial<Model>({ id: 'sol', efforts: ['medium'] })];
  const models = Promise.withResolvers<void>();
  const received: (AgentOptions & { agent: AgentId })[] = [];
  const turns = createChatTurns({
    store, getPlatform: bridgePlatform, scheduleFrame: queueMicrotask,
    ensureModelsLoaded: () => models.promise,
    alignModel: conv => { conv.activeModel = 'sol'; },
    startTurn: syncStartTurn((_platform, agent, options) => {
      received.push({ agent, ...options });
      return [{ type: 'done', status: 'success' }];
    }),
  });
  const source = store.getActiveConversation();
  source.cwd = '/first-project';
  source.messages.push(chatMessage({
    id: 'limited', role: 'assistant',
    retryContext: partial<NonNullable<ChatMessage['retryContext']>>({ prompt: 'prompt pertama' }),
  }));

  const continuation = turns.continueWith('codex', 'limited');
  const other = store.addConversation({ cwd: '/second-project' });
  models.resolve();
  expect(await continuation).toBe(false);
  expect(source.activeAgent).toBe('claude');
  expect(other.messages).toEqual([]);
  expect(received).toEqual([]);

  store.selectConversation(source.id);
  const moved = turns.continueWith('codex', 'limited');
  source.cwd = '/moved-project';
  expect(await moved).toBe(false);
  expect(received).toEqual([]);

  source.cwd = '/first-project';
  expect(await turns.continueWith('codex', 'limited')).toBe(true);
  expect(received[0]).toMatchObject({ agent: 'codex', cwd: '/first-project', prompt: 'prompt pertama' });
});

test('session details are reused only after success with the same CLI session and settings', async () => {
  const store = createStore();
  store.state.platformMode = 'bridge';
  store.state.modelsByAgent.claude = [{ id: 'sonnet', label: 'Sonnet', efforts: ['medium'] }];
  const conv = store.getActiveConversation();
  conv.activeModel = 'sonnet';
  conv.activePermission = 'edit';
  const platform = createFakePlatform({ home: '/h' });
  const prompts: string[] = [];
  let settled: PromiseWithResolvers<void>;
  let status: DoneStatus = 'success';
  const turns = createChatTurns({
    store, getPlatform: () => platform, scheduleFrame: queueMicrotask,
    prepareContext: async ({ prompt }) => ({ prompt }),
    onTurnSettled: () => settled.resolve(),
    async *startTurn(_, _agent, options) {
      prompts.push(options.prompt);
      if (!options.sessionId) yield { type: 'session', sessionId: 'one' };
      yield { type: 'done', status };
    },
  });
  async function send() {
    settled = Promise.withResolvers<void>();
    expect(turns.send('Lanjut')).toBe(true);
    await settled.promise;
    return prompts.at(-1);
  }
  expect(await send()).toContain('"preset":"Auto"');
  expect(await send()).toBe('Lanjut');
  conv.activePermission = 'ask';
  status = 'error';
  expect(await send()).toContain('"preset":"Tanya"');
  status = 'success';
  expect(await send()).toContain('"preset":"Tanya"');
  expect(await send()).toBe('Lanjut');
  conv.sessions.claude = 'two';
  expect(await send()).toContain('"preset":"Tanya"');
  conv.cwd = '/h/new';
  expect(await send()).toContain('"workspace":"/h/new"');
  status = 'error';
  await send();
  const failed = requireLast(conv.messages, 'failed message');
  conv.sessions.claude = 'three';
  status = 'success';
  settled = Promise.withResolvers<void>();
  expect(turns.retry(failed.id)).toBe(true);
  await settled.promise;
  expect(await send()).toContain('"workspace":"/h/new"');
});

test('retry preserves a newly created sessionId and stop acknowledges an accepted session', async () => {
  const store = createStore();
  store.state.platformMode = 'bridge';
  store.state.modelsByAgent.claude = [{ id: 'sonnet', label: 'Sonnet', efforts: ['medium'] }];
  const calls: (string | undefined)[] = [];
  const acked: string[] = [];
  const prompts: string[] = [];
  const fake = createFakePlatform({ home: '/h' });
  const turns = createChatTurns({
    store,
    getPlatform: () => fake,
    getChats: () => ({
      async create() { return { id: 'c-output' }; },
      async beginTurn() { return { id: 't1' }; },
      recordEvent() {},
    } as unknown as ChatRepo),
    prepareContext: async ({ prompt }) => ({
      prompt,
      acknowledge: async sid => { acked.push(sid); },
    }),
    scheduleFrame: queueMicrotask,
    startTurn: syncStartTurn((_platform, _agent, options) => {
      calls.push(options.sessionId);
      prompts.push(options.prompt);
      if (calls.length === 1) {
        return [
          { type: 'session', sessionId: 'created-s1' },
          { type: 'text', delta: 'sebagian' },
          { type: 'error', code: 'ECLI', message: 'terputus' },
          { type: 'done', status: 'error' },
        ];
      }
      return [{ type: 'done', status: 'stopped' }];
    }),
  });
  const conv = store.getActiveConversation();
  conv.activeModel = 'sonnet';
  conv.cwd = '/h';
  const waitIdle = () => new Promise<void>(resolve => {
    if (!conv.running) return resolve();
    const off = store.subscribe(() => { if (!conv.running) { off(); resolve(); } });
  });

  expect(turns.send('mulai')).toBe(true);
  await waitIdle();
  expect(calls).toEqual([undefined]);
  expect(prompts[0]).toContain('"output":"/h/.stasiunai/artifacts/c-output/output"');
  expect(acked).toEqual(['created-s1']);

  const failed = requireLast(conv.messages, 'failed message');
  expect(turns.retry(failed.id)).toBe(true);
  await waitIdle();
  expect(calls).toEqual([undefined, 'created-s1']);
  expect(prompts[1]).toContain('"output":"/h/.stasiunai/artifacts/c-output/output"');
  expect(acked).toEqual(['created-s1', 'created-s1']);
});

test('a finished turn keeps background subtask ownership until the late terminal event', async () => {
  const store = createStore();
  store.state.platformMode = 'bridge';
  store.state.modelsByAgent.claude = [{ id: 'sonnet', label: 'Sonnet', efforts: ['medium'] }];
  let emitBackground: AgentOptions['onBackgroundStep'];
  const turns = createChatTurns({
    store,
    getPlatform: bridgePlatform,
    scheduleFrame: queueMicrotask,
    startTurn: async function* (_platform, _agent, options) {
      emitBackground = options.onBackgroundStep;
      yield { type: 'session', sessionId: 's-1' };
      yield { type: 'step', kind: 'tool', title: 'Subagen', detail: '', key: 'sub-1', background: true, state: 'running' };
      yield { type: 'done', status: 'success' };
    },
  });
  const conv = store.getActiveConversation();
  Object.assign(conv, { activeModel: 'sonnet', cwd: '/work/a' });
  const idle = () => new Promise<void>(resolve => {
    if (!conv.running) return resolve();
    const off = store.subscribe(() => { if (!conv.running) { off(); resolve(); } });
  });

  expect(turns.send('mulai')).toBe(true);
  await idle();
  expect(conv.running).toBe(false);
  expect(store.hasBackgroundWork()).toBe(true);
  expect(store.backgroundWork.forFolder('/work/a')).toHaveLength(1);

  if (!emitBackground) throw new Error('Missing onBackgroundStep handler');
  emitBackground({ type: 'step', kind: 'tool', title: 'Subagen', detail: 'selesai', key: 'sub-1', background: true, state: 'done' });
  expect(store.hasBackgroundWork()).toBe(false);
});

test('Claude answer after a finished background task is appended to its original reply', async () => {
  const store = createStore();
  store.state.platformMode = 'bridge';
  store.state.modelsByAgent.claude = [{ id: 'sonnet', label: 'Sonnet', efforts: ['medium'] }];
  let emitLate: AgentOptions['onBackgroundStep'];
  const recorded: [string, AgentEvent][] = [];
  const turns = createChatTurns({
    store,
    getChats: () => ({
      create: async () => ({ id: 'chat' }),
      beginTurn: async () => ({ assistantMessageId: 'original' }),
      recordEvent: (turn: { assistantMessageId: string }, event: AgentEvent) => recorded.push([turn.assistantMessageId, event]),
    } as unknown as ChatRepo),
    getPlatform: bridgePlatform,
    scheduleFrame: queueMicrotask,
    startTurn: async function* (_platform, _agent, options) {
      emitLate = options.onBackgroundStep;
      yield { type: 'text', delta: 'Mulai' };
      yield { type: 'done', status: 'success' };
    },
  });
  const conv = store.getActiveConversation();
  Object.assign(conv, { activeModel: 'sonnet', cwd: '/work/a' });
  const idle = () => new Promise<void>(resolve => {
    if (!conv.running) return resolve();
    const off = store.subscribe(() => { if (!conv.running) { off(); resolve(); } });
  });

  expect(turns.send('mulai')).toBe(true);
  await idle();
  const reply = conv.messages.findLast(message => message.role === 'assistant');
  if (!reply) throw new Error('Missing assistant reply');
  expect(reply.text).toBe('Mulai');

  if (!emitLate) throw new Error('Missing onBackgroundStep handler');
  emitLate({ type: 'text', delta: ' lanjutan' });
  emitLate({ type: 'done', status: 'success' });
  expect(reply.text).toBe('Mulai lanjutan');
  expect(recorded.at(-1)).toEqual(['original', { type: 'text', delta: ' lanjutan' }]);
});

test('interrupted checklist is supplied as background to each agent on continuation', async () => {
  const agents: AgentId[] = ['claude', 'codex', 'agy'];
  for (const agent of agents) {
    const calls: { selected: AgentId; prompt: string }[] = [];
    const { turns, conv, store, idle } = setup(async function* (_platform, selected, options) {
      calls.push({ selected, prompt: options.prompt });
      yield { type: 'done', status: 'success' };
    });
    store.state.modelsByAgent[agent] = [{ id: 'model', label: 'Model', efforts: [] }];
    conv.activeAgent = agent;
    conv.activeModel = 'model';
    conv.messages.push(chatMessage({ role: 'assistant', status: 'stopped', steps: [agentStep({ kind: 'plan', info: {
      op: 'todo', todos: [{ text: 'Periksa', status: 'completed' }, { text: 'Perbaiki', status: 'in_progress' }],
    } })] }));
    expect(turns.send('Lanjutkan')).toBe(true);
    await idle();
    expect(calls[0].selected).toBe(agent);
    expect(calls[0].prompt).toContain('"text":"Perbaiki","status":"in_progress"');
    expect(calls[0].prompt).toContain('data latar belakang');
  }
});

test('replayed approval events are answered only once for a pending request', async () => {
  const ready = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const replies: [string, boolean][] = [];
  const { turns, conv, idle } = setup(async function* (_platform, _agent, options) {
    options.onApproval?.((id, allow) => { replies.push([id, allow]); return true; });
    const request: AgentEvent = { type: 'approval', id: 'a', tool: 'Bash', detail: 'ls', write: true };
    yield request;
    yield request;
    ready.resolve();
    await finish.promise;
    yield { type: 'done', status: 'success' };
  });
  turns.send('Periksa folder');
  await ready.promise;
  expect(requireLast(conv.messages, 'assistant message').approvals).toHaveLength(1);
  expect(turns.answerApproval(conv, 'unknown', true)).toBe(false);
  expect(turns.answerApproval(conv, 'a', false)).toBe(true);
  expect(requireLast(conv.messages, 'assistant message').notes).toContain('Anda menolak tindakan Bash.');
  expect(turns.answerApproval(conv, 'a', true)).toBe(false);
  expect(replies).toEqual([['a', false]]);
  finish.resolve();
  await idle();
});

test('a command allowed for the chat is answered without a card, other commands still ask', async () => {
  const replies: string[] = [];
  const asked = Promise.withResolvers<void>();
  const again = Promise.withResolvers<void>();
  const ready = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const request = (id: string, command: string): AgentEvent =>
    ({ type: 'approval', id, tool: 'Bash', detail: command, write: false, sandboxExit: { command, cwd: '/w' } });
  const { turns, conv, idle } = setup(async function* (_platform, _agent, options) {
    options.onApproval?.(id => { replies.push(id); return true; });
    yield request('a', 'git fetch origin && git push origin main');
    asked.resolve();
    await again.promise;
    yield request('b', 'git push -u origin fitur');
    yield request('d', 'git fetch origin');
    yield request('c', 'git push --force origin main');
    ready.resolve();
    await finish.promise;
    yield { type: 'done', status: 'success' };
  });
  turns.send('Push');
  await asked.promise;
  expect(turns.answerApproval(conv, 'a', true, 'chat')).toBe(true);
  again.resolve();
  await ready.promise;
  expect(replies).toEqual(['a', 'b', 'd']);
  expect(requireLast(conv.messages, 'assistant message').approvals?.map(item => item.id)).toEqual(['c']);
  finish.resolve();
  await idle();
});

test('a permission request mid-stream notifies the chat so its card can render before the turn ends', async () => {
  const frames: (() => void)[] = [];
  const ready = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const { turns, store, conv, idle } = setup(async function* () {
    yield { type: 'text', delta: 'Saya cek dulu.' };
    yield { type: 'approval', id: 'a', tool: 'Bash', detail: 'ls', write: true };
    ready.resolve();
    await finish.promise;
    yield { type: 'done', status: 'success' };
  }, frame => frames.push(frame));
  const updates: (TurnUpdate | undefined)[] = [];
  const unsubscribe = store.subscribe(update => updates.push(update));
  turns.send('Periksa folder');
  await ready.promise;
  expect(frames).toHaveLength(1);
  frames.shift()?.();
  expect(updates.at(-1)).toMatchObject({ conversation: conv, message: conv.messages.at(-1), approvalsChanged: true });
  expect(requireLast(conv.messages, 'assistant message').approvals).toHaveLength(1);
  finish.resolve();
  await idle();
  unsubscribe();
});

test('a denied tool is visible while the agent is still streaming', async () => {
  const ready = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const { turns, conv, idle } = setup(async function* () {
    yield { type: 'denied', tool: 'Write', path: '/p/demo.md', write: true };
    ready.resolve();
    await finish.promise;
    yield { type: 'done', status: 'success' };
  });
  turns.send('Simpan catatan');
  await ready.promise;
  try {
    expect(requireLast(conv.messages, 'assistant message').notes).toContain('Izin ditolak untuk Write · /p/demo.md');
  } finally {
    finish.resolve();
    await idle();
  }
});

test('a chat turn loads folder MCP settings and expands a selected skill without changing the user message', async () => {
  const server = { name: 'demo', args: [], target: '/bin/test', enabled: true };
  const repo = partial<SettingsRepo>({ getSetting: async (key: string, fallback?: unknown) => {
    if (key === 'cli.skills.v1') return [{ name: 'demo', text: 'Instruksi dari pustaka' }];
    if (key === 'cli.mcp.v1:claude:/project') return [server];
    return fallback;
  } });
  let options: AgentOptions | undefined;
  const { turns, conv, idle } = setup(async function* (_platform, _agent, input) {
    options = input;
    yield { type: 'done', status: 'success' };
  }, queueMicrotask, () => repo);
  conv.cwd = '/project';
  conv.activePermission = 'edit';
  const prompt = '/skill demo tinjau proyek';
  turns.send(prompt);
  await idle();
  if (!options) throw new Error('Expected startTurn options');
  expect(options.prompt).toContain('Instruksi dari pustaka');
  expect(options.prompt).toContain(prompt);
  expect(options.mcpServers).toEqual([server]);
  expect(options.keepAlive).toBe(false);
  expect(conv.messages.find(item => item.role === 'user')?.text).toBe(prompt);
});

for (const agent of ['claude', 'codex', 'agy'] as const) {
  test(`${agent} gets the Browser of its chat for one turn and loses it afterwards`, async () => {
    const home = realpathSync(await mkdtemp(tmpdir() + '/turns-browser-'));
    const platform = createNodePlatform();
    platform.fs.home = async () => home;
    const server = { name: 'stasiunai-browser', target: '/usr/bin/nc', args: ['-U', '/tmp/x.sock'], enabled: true };
    const attached: unknown[] = [];
    let closed = 0;
    let fails = false;
    const inputs: AgentOptions[] = [];
    const store = createStore();
    store.state.platformMode = 'bridge';
    store.state.modelsByAgent[agent] = [{ id: 'model', label: 'Model', efforts: ['medium'] }];
    const turns = createChatTurns({
      store, getPlatform: () => platform, scheduleFrame: queueMicrotask,
      getExtensionRepo: () => partial<SettingsRepo>({ getSetting: async (_: string, fallback?: unknown) => fallback, setSetting: async () => {} }),
      attachBrowser: async conv => {
        attached.push(conv);
        return { server, policy: 'Browser policy.', close: async () => { closed += 1; } };
      },
      startTurn: async function* (_platform, _agent, input) {
        inputs.push(input);
        expect(closed).toBe(inputs.length - 1);
        if (fails) throw new Error('CLI failed');
        yield { type: 'done', status: 'success' };
      },
    });
    const conv = store.getActiveConversation();
    Object.assign(conv, { activeAgent: agent, activeModel: 'model', activePermission: 'edit', cwd: home });
    const send = async () => {
      expect(turns.send('cek halaman')).toBe(true);
      while (conv.running) await Bun.sleep(2);
    };
    try {
      await send();
      expect(attached).toEqual([conv]);
      expect(inputs[0].mcpServers).toEqual([server]);
      expect(inputs[0].prompt).toContain('Browser policy.');
      expect(inputs[0].keepAlive).toBe(false);
      expect(closed).toBe(1);
      fails = true;
      await send();
      expect(closed).toBe(2);
      // Plan mode loads no MCP server, so it gets no Browser either.
      fails = false;
      conv.activePermission = 'read-only';
      await send();
      expect(attached).toHaveLength(2);
      expect(inputs[2].mcpServers).toEqual([]);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
}

test('when attaching the Browser fails, the turn still runs and records a note', async () => {
  const home = realpathSync(await mkdtemp(tmpdir() + '/turns-browser-fail-'));
  const platform = createNodePlatform();
  platform.fs.home = async () => home;
  const inputs: AgentOptions[] = [];
  let failure: unknown = new Error('Socket\n  unavailable');
  const store = createStore();
  store.state.platformMode = 'bridge';
  store.state.modelsByAgent.claude = [{ id: 'model', label: 'Model', efforts: ['medium'] }];
  const turns = createChatTurns({
    store, getPlatform: () => platform, scheduleFrame: queueMicrotask,
    getExtensionRepo: () => partial<SettingsRepo>({ getSetting: async (_: string, fallback?: unknown) => fallback, setSetting: async () => {} }),
    attachBrowser: async () => { throw failure; },
    startTurn: async function* (_platform, _agent, input) {
      inputs.push(input);
      yield { type: 'done', status: 'success' };
    },
  });
  const conv = store.getActiveConversation();
  Object.assign(conv, { activeAgent: 'claude', activeModel: 'model', activePermission: 'edit', cwd: home });
  const send = async () => {
    expect(turns.send('cek halaman')).toBe(true);
    while (conv.running) await Bun.sleep(2);
  };
  try {
    await send();
    expect(inputs[0].mcpServers).toEqual([]);
    expect(requireLast(conv.messages, 'assistant message').notes).toContain('Browser gagal disambungkan ke agen untuk giliran ini: Socket unavailable');
    failure = 'boom';
    await send();
    expect(requireLast(conv.messages, 'assistant message').notes).toContain('Browser gagal disambungkan ke agen untuk giliran ini.');
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test('the session note names every selected folder, and only when there are several', async () => {
  const home = realpathSync(await mkdtemp(tmpdir() + '/turns-session-folders-'));
  const [web, api] = [home + '/web', home + '/api'];
  await Promise.all([mkdir(web), mkdir(api)]);
  const platform = createNodePlatform();
  platform.fs.home = async () => home;
  try {
    for (const agent of ['claude', 'codex', 'agy'] as const) {
      const prompts: string[] = [];
      const store = createStore();
      store.state.platformMode = 'bridge';
      store.state.modelsByAgent[agent] = [{ id: 'm', label: 'M', efforts: [] }];
      const turns = createChatTurns({
        store, getPlatform: () => platform, scheduleFrame: queueMicrotask,
        prepareContext: async ({ prompt }) => ({ prompt }),
        startTurn: syncStartTurn((_platform, _agent, options) => {
          prompts.push(options.prompt);
          return [{ type: 'session', sessionId: 's' }, { type: 'done', status: 'success' }];
        }),
      });
      const conv = store.getActiveConversation();
      for (const additionalDirs of [[], [api]]) {
        Object.assign(conv, { activeAgent: agent, activeModel: 'm', activePermission: 'edit', cwd: web, additionalDirs });
        expect(turns.send('halo')).toBe(true);
        while (conv.running) await Bun.sleep(2);
      }
      const notes = prompts.map(prompt => JSON.parse(prompt.split('StasiunAI session: ')[1]?.split('\n')[0] ?? 'null'));
      expect(notes[0]).toMatchObject({ workspace: web });
      expect(notes[0]).not.toHaveProperty('folders');
      // The second turn resumes the session, so the changed scope must be announced again.
      expect(notes[1]).toMatchObject({ workspace: web, folders: [web, api] });
    }
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test('session reset starts fresh for each agent and keeps app notes, skills and the Plan rules', async () => {
  const home = realpathSync(await mkdtemp(tmpdir() + '/turns-session-reset-'));
  const folder = home + '/project';
  await mkdir(folder);
  const { PLAN_PERMISSION_INSTRUCTION } = await import('../../src/core/permission-block.js');
  const settings = new Map<string, unknown>();
  const platform = createNodePlatform();
  platform.fs.home = async () => home;
  try {
    for (const agent of ['claude', 'codex', 'agy'] as const) {
      const prompts: string[] = [];
      const resumedIds: unknown[] = [];
      const store = createStore();
      store.state.platformMode = 'bridge';
      store.state.modelsByAgent[agent] = [{ id: 'm', label: 'M', efforts: [] }];
      const turns = createChatTurns({
        store, getPlatform: () => platform, scheduleFrame: queueMicrotask,
        getChats: () => ({
          async create() { return { id: `c-${agent}` }; }, async beginTurn() { return { id: 't' }; }, recordEvent() {},
        } as unknown as ChatRepo),
        getExtensionRepo: () => ({
          getSetting: async (k, fallback) => settings.get(k) ?? fallback, setSetting: async (k, v) => { settings.set(k, v); },
        }),
        prepareContext: async ({ prompt }) => ({ prompt: `${APP_NOTE}\n\n---\n${prompt}`, resetSession: true }),
        startTurn: syncStartTurn((_platform, _agent, options) => {
          prompts.push(options.prompt);
          resumedIds.push(options.sessionId);
          return [{ type: 'session', sessionId: `s-${prompts.length}` }, { type: 'usage', inputTokens: 1, outputTokens: 1 }, { type: 'done', status: 'success' }];
        }),
      });
      const conv = store.getActiveConversation();
      for (const permission of ['edit', 'read-only'] as const) {
        Object.assign(conv, { activeAgent: agent, activeModel: 'm', activePermission: permission, cwd: folder });
        expect(turns.send('halo')).toBe(true);
        while (conv.running) await Bun.sleep(2);
      }
      expect(resumedIds).toEqual([undefined, undefined]);
      expect(conv.sessions[agent]).toBe('s-2');
      expect(prompts[1].endsWith(PLAN_PERMISSION_INSTRUCTION)).toBe(true);
      for (const prompt of prompts) {
        expect(prompt.startsWith(APP_NOTE)).toBe(true);
        expect(prompt).toContain(CATALOG_HEADER);
        expect(prompt).toContain('StasiunAI session: ');
      }
    }
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test('turns keep APP_NOTE first, deduplicate unchanged catalogs, expand stasiunai-create-skills once, and resend on retry or toggle', async () => {
  const home = realpathSync(await mkdtemp(tmpdir() + '/turns-ext-'));
  const folder = home + '/project';
  await mkdir(folder);
  const settings = new Map<string, unknown>();
  const repo: SettingsRepo = {
    getSetting: async (k, fallback) => settings.get(k) ?? fallback,
    setSetting: async (k, v) => { settings.set(k, v); },
  };
  const platform = createNodePlatform();
  platform.fs.home = async () => home;
  const prompts: string[] = [];
  let nextStatus: DoneStatus = 'success';
  const store = createStore();
  store.state.platformMode = 'bridge';
  store.state.modelsByAgent.claude = [{ id: 'sonnet', label: 'Sonnet', efforts: ['medium'] }];
  const turns = createChatTurns({
    store,
    getPlatform: () => platform,
    getExtensionRepo: () => repo,
    scheduleFrame: queueMicrotask,
    prepareContext: async ({ prompt, sessionId }) => ({
      prompt: sessionId ? prompt : `${APP_NOTE}\n\n---\n${prompt}`,
      resume: Boolean(sessionId),
    }),
    startTurn: async function* (_platform, _agent, input) {
      prompts.push(input.prompt);
      if (!input.sessionId) yield { type: 'session', sessionId: 'sess-1' };
      yield { type: 'usage', inputTokens: 100, outputTokens: 5 };
      yield { type: 'done', status: nextStatus };
    },
  });
  const conv = store.getActiveConversation();
  Object.assign(conv, { activeModel: 'sonnet', activePermission: 'edit', cwd: folder });
  const idle = () => new Promise<void>(resolve => {
    if (!conv.running) return resolve();
    const off = store.subscribe(() => { if (!conv.running) { off(); resolve(); } });
  });

  try {
    // Turn 1: APP_NOTE stays at byte 0; catalog sits after APP_NOTE; stasiunai-create-skills stays compact.
    expect(turns.send('halo')).toBe(true);
    await idle();
    expect(prompts[0].startsWith(APP_NOTE + '\n\n---\n' + CATALOG_HEADER)).toBe(true);
    expect(prompts[0]).toContain('\n\n---\nhalo\n\nStasiunAI session: ');
    expect(prompts[0]).not.toContain('stasiunai-skill');
    const latestEstimate = () => promptEstimates.get(requireLast(conv.messages, 'assistant').usage ?? {});
    expect(latestEstimate()?.total).toBe(Math.ceil(prompts[0].length / 4));
    expect(latestEstimate()?.parts.instructions).toBe(Math.ceil(APP_NOTE.length / 4));
    expect(latestEstimate()?.parts.extensions).toBeGreaterThan(0);

    // Turn 2: resumed with unchanged catalog -> only the user prompt.
    expect(turns.send('lanjut')).toBe(true);
    await idle();
    expect(prompts[1]).toBe('lanjut');
    expect(latestEstimate()).toMatchObject({ total: 2, parts: { instructions: 0, extensions: 0, session: 0, request: 2 } });

    // Turn 3: skill request expands stasiunai-create-skills only (no repeated catalog).
    expect(turns.send('buatkan skillnya')).toBe(true);
    await idle();
    expect(prompts[2].startsWith(SELECTED_SKILL_HEADER + '\n')).toBe(true);
    expect(prompts[2]).toContain('End the reply with one fenced stasiunai-skill block');
    expect(prompts[2]).not.toContain(CATALOG_HEADER);
    expect(prompts[2].endsWith('\n\n---\nbuatkan skillnya')).toBe(true);

    // Turn 4: follow-up skill request does not repeat already delivered stasiunai-create-skills.
    expect(turns.send('ubah deskripsi skillnya')).toBe(true);
    await idle();
    expect(prompts[3]).toBe('ubah deskripsi skillnya');

    // Turn 5: failed turn clears delivered extension state so retry resends the catalog.
    nextStatus = 'error';
    expect(turns.send('coba gagal')).toBe(true);
    await idle();
    expect(prompts[4]).toBe('coba gagal');
    const failed = requireLast(conv.messages, 'failed message');
    nextStatus = 'success';
    expect(turns.retry(failed.id)).toBe(true);
    await idle();
    expect(prompts[5].startsWith(CATALOG_HEADER)).toBe(true);
    expect(prompts[5]).toContain('\n\n---\ncoba gagal\n\nStasiunAI session: ');

    // Turn 6: switching to Plan with withheld MCP sends only the compact MCP request instruction (no repeated catalog).
    const { catalog } = await import('../../src/core/extensions.js');
    const loaded = await catalog(platform, repo, folder, conv.id);
    const scope = loaded.scopes[1];
    if (!scope?.mcp) throw new Error('Missing project MCP scope');
    await scope.mcp.save('demo', 'https://example.com/mcp');
    const server = (await catalog(platform, repo, folder, conv.id)).items.find(i => i.name === 'demo');
    if (!server) throw new Error('Missing demo MCP server');
    await server.toggle(true);
    // PermissionPreset omits legacy 'read', while turns.ts still handles it at runtime.
    conv.activePermission = 'read' as unknown as PermissionPreset;
    expect(turns.send('cek plan')).toBe(true);
    await idle();
    expect(prompts[6]).not.toContain(CATALOG_HEADER);
    expect(prompts[6]).toContain('not loaded in StasiunAI Plan: ["demo"]');
    expect(prompts[6]).toContain('\n\n---\ncek plan\n\nStasiunAI session: ');
    expect(prompts[6].endsWith('\n\n' + (await import('../../src/core/permission-block.js')).PLAN_PERMISSION_INSTRUCTION)).toBe(true);

    // Turn 7: switching back to Auto with demo enabled changes catalogKey and resends the full catalog with ToolSearch.
    conv.activePermission = 'edit';
    expect(turns.send('pakai mcp')).toBe(true);
    await idle();
    expect(prompts[7].startsWith(CATALOG_HEADER)).toBe(true);
    expect(prompts[7]).toContain('ToolSearch');
    expect(prompts[7]).toContain('Allowed MCP: ["demo"]');
    expect(prompts[7]).toContain('\n\n---\npakai mcp\n\nStasiunAI session: ');

    // Simulated reload: a new createChatTurns instance with the same repo keeps delivered catalog/session state.
    const reloadedPrompts: string[] = [];
    const reloadedTurns = createChatTurns({
      store,
      getPlatform: () => platform,
      getExtensionRepo: () => repo,
      scheduleFrame: queueMicrotask,
      prepareContext: async ({ prompt, sessionId }) => ({
        prompt: sessionId ? prompt : `${APP_NOTE}\n\n---\n${prompt}`,
        resume: Boolean(sessionId),
      }),
      startTurn: async function* (_platform, _agent, input) {
        reloadedPrompts.push(input.prompt);
        yield { type: 'done', status: 'success' };
      },
    });
    const reloadedConv = { ...conv, messages: [...conv.messages], sessions: { ...conv.sessions } };
    store.state.conversations = [reloadedConv];
    store.state.activeConversationId = reloadedConv.id;
    expect(reloadedTurns.send('setelah reload')).toBe(true);
    await new Promise<void>(resolve => {
      if (!reloadedConv.running) return resolve();
      const off = store.subscribe(() => { if (!reloadedConv.running) { off(); resolve(); } });
    });
    expect(reloadedPrompts[0]).not.toContain(CATALOG_HEADER);
    expect(reloadedPrompts[0]).not.toContain('StasiunAI session: ');
    expect(reloadedPrompts[0].endsWith('setelah reload')).toBe(true);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test('the agent sees the current device on each turn without adding it to user messages', async () => {
  const prompts: string[] = [];
  let selected = 'avd:Pixel';
  const { turns, conv, idle } = setup(async function* (_, __, input) {
    prompts.push(input.prompt);
    yield { type: 'done', status: 'success' };
  }, queueMicrotask, () => null, () => selected);
  expect(turns.send('cek')).toBe(true);
  await idle();
  expect(prompts[0]).toContain('avd:Pixel');
  expect(JSON.stringify(conv.messages.filter(m => m.role === 'user'))).not.toContain('avd:Pixel');
  selected = 'serial:ABC';
  expect(turns.send('lagi')).toBe(true);
  await idle();
  expect(prompts[1]).toContain('serial:ABC');
  expect(prompts[1]).not.toContain('avd:Pixel');
});

test('unfinished plan notes from interrupted turns accompany the resumed CLI session', async () => {
  const prompts: string[] = [];
  const seenSessionIds: Array<string | undefined> = [];
  const store = createStore();
  store.state.platformMode = 'bridge';
  const conv = store.getActiveConversation();
  conv.loaded = true;
  conv.activeAgent = 'claude';
  conv.activeModel = 'm';
  conv.sessions.claude = 's-existing';
  conv.messages.push({
    id: 'ast-prev', role: 'assistant', createdAt: 1, agent: 'claude', model: 'm', text: 'terhenti', status: 'stopped',
    steps: [{ id: 'p1', kind: 'plan', title: 'Rencana', detail: '', state: 'done', info: { op: 'todo', todos: [{ text: 'Rapikan tes', status: 'in_progress' }] } }],
  });
  store.state.modelsByAgent.claude = [{ id: 'm', label: 'M', efforts: [] }];
  const turns = createChatTurns({
    store, getPlatform: () => ({ id: 'test', kind: 'fake' }) as unknown as Platform, scheduleFrame: queueMicrotask,
    getChats: () => ({ async create() { return { id: conv.id }; }, async beginTurn() { return { id: 't' }; }, recordEvent() {} } as unknown as ChatRepo),
    prepareContext: async ({ prompt }) => ({ prompt, resume: true }),
    startTurn: async function* (_platform, _agent, input) {
      prompts.push(input.prompt);
      seenSessionIds.push(input.sessionId);
      yield { type: 'done', status: 'success' };
    },
  });
  expect(turns.send('lanjut')).toBe(true);
  while (conv.running) await Bun.sleep(2);
  expect(seenSessionIds).toEqual(['s-existing']);
  expect(prompts[0]).toContain('Rencana dari giliran yang terhenti');
  expect(prompts[0]).toContain('Rapikan tes');
});
