// Shared harness for turn retry tests: a real store and queue with a gated fake agent.
import { createConversationService } from '../../src/core/conversations.js';
import { openStore } from '../../src/core/store/repo.js';
import type { AgentEvent, AgentId } from '../../src/core/types.js';
import type { AgentOptions } from '../../src/core/agents/common.js';
import { createNodePlatform } from '../../src/platform/node.js';
import { createConversation, createStore, type Conversation, type Store } from '../../src/ui/state.js';
import { createTaskQueue, type RetryConfirmDetails } from '../../src/ui/task-queue.js';
import { createChatTurns, type TurnDeps } from '../../src/ui/turns.js';
import { makePartialPlatform } from './editor-platform-fixture.js';

interface TestRun {
  agent: AgentId;
  options: AgentOptions;
  release: (events?: AgentEvent[]) => void;
}

const nodePlatform = createNodePlatform();

export function requireValue<T>(value: T | null | undefined, label: string): T {
  if (value === null || value === undefined) throw new Error(`Expected ${label}`);
  return value;
}

function modelCatalog(store: Store) {
  store.state.modelsByAgent.claude = [
    { id: 'sonnet', label: 'Sonnet', efforts: ['low', 'medium'], variants: { low: 'sonnet-low', medium: 'sonnet' } },
  ];
  store.state.modelsByAgent.codex = [{ id: 'gpt', label: 'GPT', efforts: ['medium'] }];
  store.state.modelsByAgent.agy = [{ id: 'gemini', label: 'Gemini', efforts: ['medium'] }];
}

export async function setup(dir: string, startTurn?: TurnDeps['startTurn']) {
  const repo = await openStore(nodePlatform, { dir });
  const chats = createConversationService(nodePlatform, repo);
  const store = createStore();
  store.state.platformMode = 'bridge';
  modelCatalog(store);
  const runs: TestRun[] = [];
  const agent: TurnDeps['startTurn'] = startTurn ?? (async function* (_platform, agentId, options) {
    const gate = Promise.withResolvers<AgentEvent[]>();
    const run: TestRun = { agent: agentId, options, release: (events = []) => gate.resolve(events) };
    runs.push(run);
    yield { type: 'session', sessionId: options.sessionId ?? `session-${runs.length}` };
    const events = await gate.promise;
    yield* events;
    if (!events.some(event => event.type === 'done')) yield { type: 'done', status: 'success' };
  });
  let queue: ReturnType<typeof createTaskQueue>;
  const turns = createChatTurns({
    store,
    getPlatform: () => makePartialPlatform({ kind: 'bridge' }),
    getChats: () => chats,
    startTurn: agent,
    scheduleFrame: queueMicrotask,
    getPermissionEnv: () => ({ platformKind: 'bridge', accessState: 'granted' }),
    onTurnSettled: (conv, _agent, message, info) => queue.onSettled(conv, message, info),
  });
  const confirmations: RetryConfirmDetails[] = [];
  queue = createTaskQueue({
    store, turns, getRepo: () => repo, getChats: () => chats,
    onRetryNeedsConfirmation: details => { confirmations.push(details); },
  });
  const chat = (fields: Partial<Conversation> = {}) => {
    const conv = createConversation({
      cwd: '/work/a', activeAgent: 'claude', activeModel: 'sonnet', activeEffort: 'low', activePermission: 'read-only', ...fields,
    });
    store.state.conversations.push(conv);
    return conv;
  };
  return { repo, chats, store, queue, runs, chat, confirmations };
}

export const until = async (check: () => boolean, label = 'condition') => {
  const deadline = Date.now() + 3_000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await Bun.sleep(5);
  }
};
