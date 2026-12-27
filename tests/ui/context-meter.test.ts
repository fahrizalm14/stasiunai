import { estimatePrompt, promptEstimates } from '../../src/ui/prompt-estimate.js';
import { expect, test } from 'bun:test';
import { mkdir, readFile } from 'node:fs/promises';
import * as agy from '../../src/core/agents/agy.js';
import * as claude from '../../src/core/agents/claude.js';
import * as codex from '../../src/core/agents/codex.js';
import { pickUsage, usageEvent } from '../../src/core/agents/common.js';
import { activeSessionContext, createContextMeter, turnBreakdown } from '../../src/ui/context-meter.js';
import { openStore } from '../../src/core/store/repo.js';
import { createNodePlatform } from '../../src/platform/node.js';
import { createMemoryServices } from '../../src/ui/memory-services.js';
import { createPersistence } from '../../src/ui/persist.js';
import { createStore } from '../../src/ui/state.js';
import type { StreamState } from '../../src/core/agents/stream-state.js';
import type { AgentEvent } from '../../src/core/types.js';
import type { Platform } from '../../src/platform/contract.js';
import type { CompactOptions, ContextPopover, MeterUsage } from '../../src/ui/context-meter.js';
import type { AgentId, Conversation } from '../../src/ui/state.js';
import { withStoreDir } from '../store/fixture.js';
import { requireAll, requireElement, requireItem, withDOM } from './dom-fixture.js';
import type { TestElement } from './dom-fixture.js';
import { chatMessage, conversationFixture, type ChatMessageFields } from './partial-fixtures.js';

interface MeterAdapter {
  parseLine(line: string, state: StreamState): AgentEvent[];
}

type PopoverOpenOpts = Parameters<ContextPopover['openCustom']>[0];

function defined<T>(value: T | null | undefined, label: string): T {
  if (value == null) throw new Error(`Expected ${label} to be defined`);
  return value;
}

const samples = new URL('../../docs/reference/cli-samples/', import.meta.url);
const fmt = (n: number) => n.toLocaleString('id-ID');

/** Usage exactly as the app stores it on an assistant message: the last usage event of one recorded turn. */
async function recordedUsage(adapter: MeterAdapter, file: string): Promise<MeterUsage> {
  const source = await readFile(new URL(file, samples), 'utf8');
  const state: StreamState = {};
  const events = source.split(/\r?\n/).flatMap(line => adapter.parseLine(line, state));
  return defined(pickUsage(events.filter(event => event.type === 'usage').at(-1)), `usage in ${file}`) as MeterUsage;
}

function conversation(agent: AgentId, usage: MeterUsage, extra: ChatMessageFields[] = []): Conversation {
  return conversationFixture({
    id: 'c1', persisted: true, running: false, activeAgent: agent, activeModel: null as unknown as string,
    messages: [
      { id: 'u1', role: 'user', agent: undefined, text: 'Tambah fitur' },
      { id: 'a1', role: 'assistant', agent, status: 'done', usage },
      ...extra,
    ],
  });
}

function mountMeter(root: TestElement) {
  const host = document.createElement('div');
  root.append(host);
  let opened: PopoverOpenOpts | null = null;
  const meter = createContextMeter(host, {
    popover: { openCustom(opts) { opened = opts; return true; }, close() { opened = null; } },
    async onCompact() {},
  });
  return { host, meter, opened: () => opened };
}

test('Claude edit recording: active context is the last request, not the turn total', async () => {
  const usage = await recordedUsage(claude, 'claude-edit.jsonl');
  const stats = defined(activeSessionContext(conversation('claude', usage)), 'claude stats');
  expect(stats.known).toBe(true);
  expect(stats.tokens).toBe(43_040);
  expect(stats.window).toBe(1_000_000);
  expect(turnBreakdown(usage)).toEqual({
    totalIn: 124_803, fresh: 6, cacheRead: 104_450, cacheWrite: 20_347, output: 826, thinking: 249,
  });
});

test('Antigravity edit recording: active context comes from the last step', async () => {
  const usage = await recordedUsage(agy, 'agy-edit.jsonl');
  const stats = defined(activeSessionContext(conversation('agy', usage)), 'agy stats');
  expect(stats.known).toBe(true);
  expect(stats.tokens).toBe(14_011);
  expect(turnBreakdown(usage).totalIn).toBe(41_208);
});

test('Codex edit recording has no active context size, so the meter shows unknown and never a percentage of the total', async () => {
  const usage = await recordedUsage(codex, 'codex-edit.jsonl');
  expect(usage.inputTokens).toBe(67_216);
  const stats = defined(activeSessionContext(conversation('codex', usage)), 'codex stats');
  expect(stats.known).toBe(false);
  expect(stats.tokens).toBeNull();
  expect(stats.percent).toBe(0);
  expect(stats.level).toBe('normal');

  await withDOM(async root => {
    const { host, meter, opened } = mountMeter(root);
    meter.render(conversation('codex', usage));
    const btn = requireElement(host, '.context-meter-btn');
    expect(btn.hidden).toBe(false);
    expect(requireElement(btn, '.context-meter-label').textContent).toBe('—');
    expect(btn.getAttribute('aria-label')).toBe('Konteks sesi belum diketahui');
    btn.dispatchEvent(new Event('click'));
    const content = defined(opened(), 'opened popover').content;
    expect(requireElement(content, '.context-popover-stat').textContent).toContain('Konteks belum diketahui');
    expect(content.querySelector('.context-popover-pct')).toBeNull();
    const details = requireElement(content, '.context-popover-details').textContent;
    expect(details).toContain(`Input giliran terakhirSemua permintaan${fmt(67_216)}`);
    expect(details).toContain(`Baca cache${fmt(58_368)}`);
    expect(details).not.toContain('34%');
    expect(content.querySelector('.context-compact-btn')).not.toBeNull();
  });
});

test('Antigravity uses the last request even when only one step reports usage', async () => {
  for (const [file, tokens] of [['agy-turn1.jsonl', 14_043], ['agy-turn2.jsonl', 14_281]] as const) {
    const usage = await recordedUsage(agy, file);
    expect(activeSessionContext(conversation('agy', usage))).toMatchObject({ known: true, tokens });
  }
});

test('recorded usage fills the popover with the context figure and separate turn figures for Claude', async () => {
  const usage = await recordedUsage(claude, 'claude-edit.jsonl');
  const estimate = estimatePrompt('memo\n\n---\nask!', 'memo', '', '', 'ask!');
  expect(estimate.total).toBe(4);
  promptEstimates.set(usage, estimate);
  await withDOM(async root => {
    const { host, meter, opened } = mountMeter(root);
    meter.render(conversation('claude', usage));
    expect(requireElement(host, '.context-meter-label').textContent).toBe('43K');
    expect(requireElement(host, '.context-meter-btn').title).not.toContain('%');
    requireElement(host, '.context-meter-btn').dispatchEvent(new Event('click'));
    const details = requireElement(defined(opened(), 'opened popover').content, '.context-popover-details').textContent;
    expect(details).toContain(`Input giliran terakhirSemua permintaan${fmt(124_803)}`);
    expect(details).toContain('Estimasi prompt terakhir4');
    expect(details).toContain('Memori dan riwayat1');
    expect(details).toContain('Permintaan1');
    expect(details).toContain(`Baru${fmt(6)}`);
    expect(details).toContain(`Baca cache${fmt(104_450)}`);
    expect(details).toContain(`Keluaran${fmt(826)}`);
    expect(details).toContain('Termasuk keluaran');
  });
});

test('usage from before a fresh session never feeds the meter after compaction or a switch into the agent', async () => {
  const usage = await recordedUsage(claude, 'claude-edit.jsonl');
  expect(activeSessionContext(conversation('claude', usage, [
    { id: 'd1', role: 'divider', kind: 'compact', toAgent: 'claude', summary: 'Ringkasan' },
  ]))).toBeNull();
  expect(activeSessionContext(conversation('claude', usage, [
    { id: 'd2', role: 'divider', fromAgent: 'codex', toAgent: 'claude', summary: 'Pindah' },
  ]))).toBeNull();
  const afterSwitchTurn = conversation('claude', usage, [
    { id: 'd3', role: 'divider', fromAgent: 'codex', toAgent: 'claude', summary: 'Pindah' },
    { id: 'a2', role: 'assistant', agent: 'claude', status: 'streaming', usage: { inputTokens: 900, contextTokens: 900 } as MeterUsage },
  ]);
  expect(activeSessionContext(afterSwitchTurn)).toBeNull();
});

test('reopening a compacted chat hides stale usage for that agent and shows usage from the fresh session', () => withStoreDir(async dir => {
  const platform: Platform = { ...createNodePlatform(), kind: 'bridge' };
  const repo = await openStore(platform, { dir });
  const chat = defined(await repo.createConversation({}), 'created chat');
  for (const [agent, contextTokens] of [['agy', 14_011], ['claude', 43_040]] as const) {
    const session = defined(await repo.saveAgentSession({ conversationId: chat.id, agent, sessionId: `old-${agent}` }), 'saved session');
    await repo.addMessage({
      conversationId: chat.id, role: 'assistant', agent, agentSessionId: session.id, text: 'Jawaban lama',
      usage: { inputTokens: 124_803, contextTokens },
    });
  }
  const oldClaude = defined(await repo.getLastAgentSession(chat.id, 'claude'), 'old claude session');
  await repo.addMessage({
    conversationId: chat.id, role: 'assistant', agent: 'claude', agentSessionId: oldClaude.id,
    usage: { inputTokens: 200, contextTokens: 200 },
  });
  const memory = createMemoryServices({ getPlatform: () => platform, getRepo: () => repo, root: dir });
  await memory.compactConversation({ id: chat.id, persisted: true, activeAgent: 'claude' });

  async function reopen(): Promise<Conversation> {
    const store = createStore();
    const persistence = createPersistence({ store, openStoreImpl: () => openStore(platform, { dir }) });
    await persistence.init(platform);
    await persistence.openConversation(chat.id);
    return defined(store.getActiveConversation(), 'reopened conversation');
  }
  const reopened = await reopen();
  expect(reopened.messages.at(-1)).toMatchObject({ kind: 'compact', toAgent: 'claude' });
  expect(activeSessionContext(reopened)).toBeNull();
  expect(activeSessionContext({ ...reopened, activeAgent: 'agy' })?.tokens).toBe(14_011);

  const fresh = defined(await repo.saveAgentSession({ conversationId: chat.id, agent: 'claude', sessionId: 'fresh' }), 'fresh session');
  await repo.addMessage({
    conversationId: chat.id, role: 'assistant', agent: 'claude', agentSessionId: fresh.id, text: 'Jawaban baru',
    usage: { inputTokens: 500, contextTokens: 500 },
  });
  expect(activeSessionContext(await reopen())?.tokens).toBe(500);
}));

test('a streaming turn does not replace the last finished usage', async () => {
  const usage = await recordedUsage(claude, 'claude-edit.jsonl');
  const conv = conversation('claude', usage, [
    { id: 'a2', role: 'assistant', agent: 'claude', status: 'streaming', usage: { inputTokens: 900, contextTokens: 900 } as MeterUsage },
  ]);
  expect(defined(activeSessionContext(conv), 'active context').tokens).toBe(43_040);
});

test('reopening Codex history corrects legacy totals and labels unmatched usage', () => withStoreDir(async dir => {
  const platform: Platform = { ...createNodePlatform(), kind: 'bridge' };
  platform.fs.home = async () => dir;
  const repo = await openStore(platform, { dir });
  const chat = defined(await repo.createConversation({}), 'created chat');
  const threadId = '01a289b8-a3fd-7342-ba54-6bff7eb958fa';
  const session = defined(await repo.saveAgentSession({ conversationId: chat.id, agent: 'codex', sessionId: threadId }), 'codex session');
  const rolloutDir = `${dir}/.codex/sessions/2026/12/18`;
  await mkdir(rolloutDir, { recursive: true });
  const records = [];
  for (const [input, cached, output, lastInput] of [[206_612, 183_632, 1540, 34_354], [385_627, 360_402, 2346, 36_584]] as const) {
    records.push({ type: 'task_started' }, {
      type: 'token_count', info: {
        total_token_usage: { input_tokens: input, cached_input_tokens: cached, output_tokens: output },
        last_token_usage: { input_tokens: lastInput },
      },
    }, { type: 'task_complete' });
    await repo.addMessage({
      conversationId: chat.id, role: 'assistant', agent: 'codex', agentSessionId: session.id,
      usage: { inputTokens: input, cacheReadTokens: cached, outputTokens: output },
    });
  }
  await Bun.write(`${rolloutDir}/rollout-2026-12-18T22-15-09-${threadId}.jsonl`,
    records.map(payload => JSON.stringify({ type: 'event_msg', payload })).join('\n'));
  await repo.addMessage({
    conversationId: chat.id, role: 'assistant', agent: 'codex', agentSessionId: session.id,
    usage: { inputTokens: 32_000, outputTokens: 200, usageScope: 'turn' },
  });
  await repo.addMessage({
    conversationId: chat.id, role: 'assistant', agent: 'codex', agentSessionId: session.id,
    usage: { inputTokens: 500_000, outputTokens: 2_900 },
  });

  const store = createStore();
  const persistence = createPersistence({ store, openStoreImpl: () => openStore(platform, { dir }) });
  await persistence.init(platform);
  await persistence.openConversation(chat.id);
  const reopened = defined(store.getActiveConversation(), 'reopened conversation');
  expect(reopened.messages.map(message => (message.usage as MeterUsage | null | undefined)?.usageScope)).toEqual(['turn', 'turn', 'turn', 'session']);
  expect(reopened.messages[1].usage).toMatchObject({
    inputTokens: 179_015, cacheReadTokens: 176_770, outputTokens: 806, contextTokens: 36_584,
  });
  expect(reopened.messages[2].usage?.inputTokens).toBe(32_000);
  expect(((await repo.listMessages(chat.id))[1]?.usage as MeterUsage | null | undefined)?.inputTokens).toBe(385_627);
  await withDOM(async root => {
    const { host, meter, opened } = mountMeter(root);
    meter.render(reopened);
    requireElement(host, '.context-meter-btn').dispatchEvent(new Event('click'));
    const details = requireElement(defined(opened(), 'opened popover').content, '.context-popover-details').textContent;
    expect(details).toContain('Total sesi500.000');
  });
}));

test('missing context shows the previous measurement as stale only within the active session', async () => {
  const conv = conversation('codex', { inputTokens: 100, contextTokens: 80 }, [
    { role: 'assistant', agent: 'codex', status: 'done', usage: { inputTokens: 500 } },
  ]);
  expect(activeSessionContext(conv)).toMatchObject({ known: false, previousTokens: 80 });
  await withDOM(async root => {
    const { host, meter, opened } = mountMeter(root);
    meter.render(conv);
    requireElement(host, 'button').dispatchEvent(new Event('click'));
    expect(requireElement(defined(opened(), 'opened popover').content, '.context-popover-stat').textContent).toContain('giliran sebelumnya: 80 token');
  });
  conv.messages.splice(2, 0, chatMessage({ role: 'divider', kind: 'compact', toAgent: 'codex' }));
  expect(defined(activeSessionContext(conv), 'active context').previousTokens).toBeUndefined();
});

test('missing cache data stays unknown and explicit zero survives persistence normalization', async () => {
  expect(turnBreakdown({ inputTokens: 500, outputTokens: 20 })).toEqual({
    totalIn: 500, fresh: null, cacheRead: null, cacheWrite: null, output: 20, thinking: 0,
  });
  const [usage] = usageEvent({ input_tokens: 500, cache_read_tokens: 0, cache_write_tokens: 0 });
  expect(turnBreakdown(defined(pickUsage(usage), 'normalized usage'))).toMatchObject({ fresh: 500, cacheRead: 0, cacheWrite: 0 });
  await withDOM(async root => {
    const { host, meter, opened } = mountMeter(root);
    meter.render(conversation('codex', { inputTokens: 500, cacheReadTokens: 0 }));
    requireElement(host, '.context-meter-btn').dispatchEvent(new Event('click'));
    const details = requireElement(defined(opened(), 'opened popover').content, '.context-popover-details').textContent;
    expect(details).toContain('Barutidak diketahui');
    expect(details).toContain('Baca cache0 (0%)');
    expect(details).toContain('Tulis cachetidak diketahui');
  });
});

test('stage G: a double click on compact runs one compaction, and unknown context still offers it', async () => {
  await withDOM(async root => {
    let compacted = 0;
    const host = document.createElement('div');
    root.append(host);
    const popoverState: { opened: PopoverOpenOpts | null } = { opened: null };
    const meter = createContextMeter(host, {
      popover: { openCustom(opts) { popoverState.opened = opts; return true; }, close() {} },
      async onCompact() { compacted += 1; await new Promise(resolve => setTimeout(resolve, 5)); },
    });
    meter.render(conversation('codex', { inputTokens: 67_216, outputTokens: 196 }));
    requireElement(host, '.context-meter-btn').dispatchEvent(new Event('click'));
    const action = requireElement(defined(popoverState.opened, 'opened popover').content, '.context-compact-btn');
    expect(action).not.toBeNull();
    action.dispatchEvent(new Event('click'));
    action.dispatchEvent(new Event('click'));
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(compacted).toBe(1);
  });
});

test('compact reports chunk progress and can be cancelled without leaving the action stuck', async () => {
  await withDOM(async root => {
    const host = document.createElement('div');
    root.append(host);
    const popoverState: { opened: PopoverOpenOpts | null } = { opened: null };
    let signal: AbortSignal | undefined;
    const meter = createContextMeter(host, {
      popover: { openCustom(opts) { popoverState.opened = opts; return true; }, close() {} },
      async onCompact(_conv, options?: CompactOptions) {
        const opts = defined(options, 'compact options');
        signal = opts.signal;
        opts.onProgress({ current: 2, total: 4 });
        await new Promise(resolve => opts.signal.addEventListener('abort', resolve, { once: true }));
      },
    });
    meter.render(conversation('codex', { inputTokens: 500 }));
    requireElement(host, '.context-meter-btn').dispatchEvent(new Event('click'));
    const panel = defined(popoverState.opened, 'opened popover').content;
    const action = requireElement(panel, '.context-compact-btn');
    action.dispatchEvent(new Event('click'));
    expect(requireElement(panel, 'progress').getAttribute('value')).toBe('1');
    expect(requireElement(panel, 'progress').getAttribute('max')).toBe('4');
    expect(requireElement(panel, '.context-compact-progress').textContent).toContain('bagian 2 dari 4');
    const cancel = requireItem(requireAll(panel, 'button'), el => el.textContent === 'Batalkan pemadatan', 'cancel button');
    cancel.dispatchEvent(new Event('click'));
    expect(defined(signal, 'abort signal').aborted).toBe(true);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(action.disabled).toBe(false);
    expect(cancel.hidden).toBe(true);
    expect(requireElement(panel, 'progress').hidden).toBe(true);
  });
});

test('switching chats dismisses the previous context and its compact action', () => withDOM(root => {
  const { host, meter, opened } = mountMeter(root);
  meter.render(conversation('claude', { contextTokens: 23000 }));
  requireElement(host, '.context-meter-btn').dispatchEvent(new Event('click'));
  expect(opened()).toBeTruthy();
  meter.render(conversation('codex', { contextTokens: 9000 }));
  expect(opened()).toBeNull();
  expect(requireElement(host, '.context-meter-btn').textContent).toBe('9K');
}));
