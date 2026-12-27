import { describe, expect, test } from 'bun:test';
import { createLocalSessionSync, shouldClientPersist } from '../../src/ui/local-session-sync.js';
import { createChatTurns, type TurnDeps } from '../../src/ui/turns.js';
import { createStore } from '../../src/ui/state.js';
import type { AgentEvent } from '../../src/core/types.js';
import type { AgentOptions } from '../../src/core/agents/common.js';
import type { Platform } from '../../src/platform/contract.js';
import type { SessionSyncEvent } from '../../src/platform/session-sync.js';
import { makePartialPlatform } from './editor-platform-fixture.js';
import { chatMessage, partial } from './partial-fixtures.js';

function makePlatform(overrides: Record<string, unknown> = {}): Platform {
  return Object.assign(makePartialPlatform({ kind: 'bridge' }), overrides) as Platform;
}

describe('Stage 1 app-level local session sync', () => {
  test('non-queued turns send sessionKey and sessionMeta when platform exposes sessions.start', async () => {
    const store = createStore();
    store.state.platformMode = 'bridge';
    store.state.modelsByAgent.claude = [{ id: 'sonnet', label: 'Sonnet', efforts: ['medium'] }];
    const conv = store.getActiveConversation();
    conv.id = 'chat-non-queue';
    conv.loaded = true;
    conv.activeAgent = 'claude';
    conv.cwd = '/repo';
    conv.activeModel = 'sonnet';
    let captured: AgentOptions | undefined;
    const platform = makePlatform({
      sessions: {
        start: () => ({}),
        attach: () => ({}),
        status: async () => ({ state: 'missing' }),
        list: async () => [],
        kill: async () => ({}),
      },
    });
    const turns = createChatTurns({
      store,
      getPlatform: () => platform,
      scheduleFrame: (cb) => cb(),
      startTurn: async function* (_p, _a, opts): AsyncGenerator<AgentEvent> {
        captured = opts;
        yield { type: 'text', delta: 'halo' };
        yield { type: 'done', status: 'success' };
      },
    });

    const started = turns.send('uji non-queue', 'uji', [], conv);
    expect(started).toBe(true);
    await new Promise(resolve => setTimeout(resolve, 25));

    expect(captured?.sessionKey).toBeTruthy();
    expect(captured?.sessionMeta).toMatchObject({
      conversationId: conv.id,
      assistantMessageId: captured?.sessionKey,
      agent: 'claude',
      prompt: 'uji non-queue',
    });
  });

  test('adoption skips client resumeTurn when host reports hostPersisted', async () => {
    const store = createStore();
    store.state.platformMode = 'bridge';
    store.state.modelsByAgent.claude = [{ id: 'sonnet', label: 'Sonnet', efforts: ['medium'] }];
    const conv = store.getActiveConversation();
    conv.id = 'chat-adopt-host';
    conv.loaded = true;
    const msg = chatMessage({
      id: 'ast-host-1',
      role: 'assistant',
      agent: 'claude',
      text: '',
      steps: [],
      status: 'streaming',
    });
    conv.messages = [chatMessage({ id: 'usr-host-1', role: 'user', text: 'lanjut' }), msg];

    let resumed = 0;
    let recorded = 0;
    const platform = makePlatform({
      sessions: {
        start: () => ({}),
        attach: () => ({}),
        status: async (id: string) => ({ state: 'running', id, hostPersisted: true }),
        list: async () => [],
        kill: async () => ({}),
      },
    });
    type ChatService = NonNullable<ReturnType<NonNullable<TurnDeps['getChats']>>>;
    const chats = partial<ChatService>({
      resumeTurn: (input) => {
        resumed += 1;
        return partial<ReturnType<ChatService['resumeTurn']>>({ ...input });
      },
      recordEvent: async () => { recorded += 1; },
    });

    const turns = createChatTurns({
      store,
      getPlatform: () => platform,
      getChats: () => chats,
      scheduleFrame: (cb) => cb(),
      attachTurn: async function* (): AsyncGenerator<AgentEvent> {
        yield { type: 'text', delta: 'dari host' };
        yield { type: 'done', status: 'success' };
      },
    });

    const ok = turns.adopt(conv, {
      id: 'turn-host-1',
      assistantMessageId: 'ast-host-1',
      prompt: 'lanjut',
      context: { agent: 'claude', cwd: '/repo', permission: 'edit', effort: 'medium' },
    });
    expect(ok).toBe(true);
    await new Promise(resolve => setTimeout(resolve, 25));

    expect(resumed).toBe(0);
    expect(recorded).toBe(0);
    expect(msg.text).toBe('dari host');
    expect(msg.status).toBe('done');
  });

  test('local session sync tracks multiple chats and deduplicates broadcasts', () => {
    const events: string[] = [];
    let listener: ((event: SessionSyncEvent) => void) | null = null;
    const sync = createLocalSessionSync({
      onStarted: (s) => events.push(`start:${s.id}:${s.meta?.conversationId ?? ''}`),
      onApproval: (s, id) => events.push(`approval:${s.id}:${id}`),
      onApprovalResolved: (s, id) => events.push(`resolved:${s.id}:${id}`),
      onStopped: (s) => events.push(`stop:${s.id}`),
      onExit: (s) => events.push(`exit:${s.id}:${s.stopped}`),
    });

    const platform = makePlatform({
      sessions: {
        subscribe: (cb: (event: SessionSyncEvent) => void) => {
          listener = cb;
          return () => { listener = null; };
        },
      },
    });
    const detach = sync.attach(platform);
    expect(listener).not.toBeNull();

    listener!({ type: 'started', id: 't1', meta: { conversationId: 'c1', agent: 'claude' } });
    listener!({ type: 'started', id: 't2', meta: { conversationId: 'c2', agent: 'codex' } });
    listener!({ type: 'approval', id: 't1', approvalId: 'req-1' });
    listener!({ type: 'approval', id: 't1', approvalId: 'req-1' });
    listener!({ type: 'approval-resolved', id: 't1', approvalId: 'req-1' });
    listener!({ type: 'approval-resolved', id: 't1', approvalId: 'req-1' });
    listener!({ type: 'stopped', id: 't1' });
    listener!({ type: 'stopped', id: 't1' });
    listener!({ type: 'exit', id: 't1', code: null, signal: 'SIGTERM', stopped: true });
    listener!({ type: 'exit', id: 't1', code: null, signal: 'SIGTERM', stopped: true });

    expect(events).toEqual([
      'start:t1:c1',
      'start:t2:c2',
      'approval:t1:req-1',
      'resolved:t1:req-1',
      'stop:t1',
      'exit:t1:true',
    ]);
    expect(sync.forConversation('c1')).toHaveLength(1);
    expect(sync.forConversation('c2')).toHaveLength(1);
    expect(sync.get('t1')?.stopped).toBe(true);
    expect(sync.get('t2')?.exited).toBe(false);
    expect(shouldClientPersist({ hostPersisted: true })).toBe(false);
    expect(shouldClientPersist({ hostPersisted: false })).toBe(true);
    expect(shouldClientPersist(null)).toBe(true);

    detach();
    expect(listener).toBeNull();
  });
});
