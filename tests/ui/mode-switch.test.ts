import { expect, test } from 'bun:test';
import { CLAUDE_CACHE_TTL_MS } from '../../src/core/agents/model-pin.js';
import type { AgentId } from '../../src/core/types.js';
import type { AgentOptions } from '../../src/core/agents/common.js';
import { modeSwitchTokens } from '../../src/ui/mode-switch.js';
import { createStore, type Conversation } from '../../src/ui/state.js';
import { createTaskFeatures, type TaskFeaturesDeps } from '../../src/ui/task-wiring.js';
import { createTurnDock } from '../../src/ui/turn-dock.js';
import { requireAll, requireElement, requireItem, withDOM } from './dom-fixture.js';
import { conversationFixture, partial, usageFixture, type ConversationFields } from './partial-fixtures.js';

const click = (node: EventTarget) => node.dispatchEvent(new Event('click'));
type PermissionMode = NonNullable<AgentOptions['permission']>;

interface ChatOptions extends ConversationFields {
  tokens?: number;
  permission?: PermissionMode;
  agent?: AgentId;
}

function chat({ tokens = 180_000, permission = 'read', agent = 'claude', ...extra }: ChatOptions = {}): Conversation {
  return conversationFixture({
    id: 'c1', persisted: true, running: false, activeAgent: agent, sessions: { [agent]: 's1' },
    messages: [
      { id: 'u1', role: 'user', text: 'Perbaiki' },
      { id: 'a1', role: 'assistant', agent, status: 'done', createdAt: Date.now() - 5000, durationMs: 4000,
        usage: usageFixture({ inputTokens: tokens, outputTokens: 10, contextTokens: tokens }), retryContext: { agent, prompt: 'Perbaiki', cwd: '/p', permission },
        blocked: { state: 'blocked', source: 'preset', agent, permission, tool: 'Write', path: null, write: true,
          message: 'Plan hanya membaca.', actions: ['change-permission'], folder: '/p' } },
    ],
    ...extra,
  });
}

test('only a cached, large Claude session that changes tools reports a rewrite', () => {
  expect(modeSwitchTokens(chat(), 'read', 'edit')).toBe(180_000);
  expect(modeSwitchTokens(chat({ permission: 'edit' }), 'edit', 'read')).toBe(180_000);
  expect(modeSwitchTokens(chat({ permission: 'edit' }), 'edit', 'ask')).toBe(0);
  // Toggling the picker without sending leaves the cached session on its last mode.
  expect(modeSwitchTokens(chat({ permission: 'edit' }), 'read', 'edit')).toBe(0);
  expect(modeSwitchTokens(chat({ tokens: 20_000 }), 'read', 'edit')).toBe(0);
  expect(modeSwitchTokens(chat({ agent: 'codex' }), 'read', 'edit')).toBe(0);
  expect(modeSwitchTokens(chat({ running: true }), 'read', 'edit')).toBe(0);
  expect(modeSwitchTokens(chat({ sessions: {} }), 'read', 'edit')).toBe(0);
  expect(modeSwitchTokens(chat(), 'read', 'edit', Date.now() + CLAUDE_CACHE_TTL_MS)).toBe(0);
});

test('the Plan prompt offers compaction before the retry only when the switch is expensive', () => withDOM(async () => {
  const calls: unknown[][] = [];
  const labels = (dock: ReturnType<typeof createTurnDock>) => requireAll(dock.el, 'button').map(node => node.textContent);
  const open = (conv: Conversation) => {
    const dock = createTurnDock({ onRecoverPermission: (...args) => { calls.push(args); } });
    dock.render(conv);
    click(requireElement(dock.el, '.turn-dock-btn-primary'));
    return dock;
  };
  expect(labels(open(chat({ tokens: 20_000 })))).not.toContain('Padatkan, lalu jalankan');
  const dock = open(chat());
  expect(dock.el.textContent).toContain('180K token');
  click(requireItem(requireAll(dock.el, 'button'), node => node.textContent === 'Padatkan, lalu jalankan', 'Padatkan, lalu jalankan'));
  expect(calls).toEqual([['a1', 'edit', 'turn', { compact: true }]]);
}));

for (const [outcome, compacted] of [['runs after', true], ['stays blocked without', null], ['stays blocked after a failed', false]] as const) {
  test(`the retry ${outcome} compaction`, () => withDOM(async () => {
    const order: unknown[][] = [];
    const store = createStore();
    const conv: Conversation = { ...store.getActiveConversation(), ...chat(), loaded: true, cwd: '/p' };
    const assistant = conv.messages[1];
    if (!assistant) throw new Error('expected assistant message');
    assistant.retryContext = { agent: 'claude', prompt: 'Perbaiki', permission: 'read', cwd: '/p' };
    store.state.conversations = [conv];
    store.state.activeConversationId = conv.id;
    const tasks = createTaskFeatures({
      store,
      persistence: partial<TaskFeaturesDeps['persistence']>({ getRepo: () => null }),
      getTurns: () => partial<ReturnType<TaskFeaturesDeps['getTurns']>>({}),
      getPlatform: () => null,
      quota: partial<TaskFeaturesDeps['quota']>({}),
      compactChat: async target => { order.push(['compact', target.id]); return compacted; },
    });
    tasks.queue.retry = async (_conv, message, override) => { order.push(['retry', message.id, override]); return true; };
    await tasks.messageHandlers.onRecoverPermission?.('a1', 'edit', 'turn', { compact: true });
    expect(order).toEqual(compacted ? [['compact', 'c1'], ['retry', 'a1', { permission: 'edit' }]] : [['compact', 'c1']]);
    expect(assistant.blocked?.state).toBe(compacted ? 'resolved' : 'blocked');
  }));
}
