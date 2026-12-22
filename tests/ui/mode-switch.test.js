import { expect, test } from 'bun:test';
import { CLAUDE_CACHE_TTL_MS } from '../../src/core/agents/model-pin.js';
import { modeSwitchTokens } from '../../src/ui/mode-switch.js';
import { createStore } from '../../src/ui/state.js';
import { createTaskFeatures } from '../../src/ui/task-wiring.js';
import { createTurnDock } from '../../src/ui/turn-dock.js';
import { withDOM } from './dom-fixture.js';

const click = node => node.dispatchEvent(new Event('click'));

function chat({ tokens = 180_000, permission = 'read', agent = 'claude', ...extra } = {}) {
  return {
    id: 'c1', persisted: true, running: false, activeAgent: agent, sessions: { [agent]: 's1' },
    messages: [
      { id: 'u1', role: 'user', text: 'Perbaiki' },
      { id: 'a1', role: 'assistant', agent, status: 'done', createdAt: Date.now() - 5000, durationMs: 4000,
        usage: { inputTokens: tokens, outputTokens: 10, contextTokens: tokens }, retryContext: { permission },
        blocked: { state: 'blocked', permission, message: 'Plan hanya membaca.', actions: ['change-permission'], folder: '/p' } },
    ],
    ...extra,
  };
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
  const calls = [];
  const labels = dock => dock.el.querySelectorAll('button').map(node => node.textContent);
  const open = conv => {
    const dock = createTurnDock({ onRecoverPermission: (...args) => { calls.push(args); } });
    dock.render(conv);
    click(dock.el.querySelector('.turn-dock-btn-primary'));
    return dock;
  };
  expect(labels(open(chat({ tokens: 20_000 })))).not.toContain('Padatkan, lalu jalankan');
  const dock = open(chat());
  expect(dock.el.textContent).toContain('180K token');
  click(dock.el.querySelectorAll('button').find(node => node.textContent === 'Padatkan, lalu jalankan'));
  expect(calls).toEqual([['a1', 'edit', 'turn', { compact: true }]]);
}));

for (const [outcome, compacted] of [['runs after', true], ['stays blocked without', null], ['stays blocked after a failed', false]]) {
  test(`the retry ${outcome} compaction`, () => withDOM(async () => {
    const order = [];
    const store = createStore();
    const conv = { ...store.getActiveConversation(), ...chat(), loaded: true, cwd: '/p' };
    conv.messages[1].retryContext = { agent: 'claude', prompt: 'Perbaiki', permission: 'read', cwd: '/p' };
    store.state.conversations = [conv];
    store.state.activeConversationId = conv.id;
    const tasks = createTaskFeatures({
      store, persistence: { getRepo: () => null },
      getTurns: () => ({}), getPlatform: () => null, quota: {},
      compactChat: async target => { order.push(['compact', target.id]); return compacted; },
    });
    tasks.queue.retry = async (_conv, message, override) => { order.push(['retry', message.id, override]); return true; };
    await tasks.messageHandlers.onRecoverPermission('a1', 'edit', 'turn', { compact: true });
    expect(order).toEqual(compacted ? [['compact', 'c1'], ['retry', 'a1', { permission: 'edit' }]] : [['compact', 'c1']]);
    expect(conv.messages[1].blocked.state).toBe(compacted ? 'resolved' : 'blocked');
  }));
}
