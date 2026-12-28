import { describe, expect, test } from 'bun:test';
import type { HostCommand } from '../../src/core/remote/host-manager.js';
import { createRemoteCommandHandler } from '../../src/ui/remote-command-handler.js';
import { createConversation, type Conversation } from '../../src/ui/state.js';

function setup(options: { ready?: boolean; loadError?: string } = {}) {
  const open = createConversation({ id: 'open', loaded: true });
  const idle = createConversation({ id: 'idle', loaded: false });
  const published: string[] = [];
  const submitted: string[] = [];
  const approvals: string[] = [];
  const many = Array.from({ length: 8 }, (_, i) => createConversation({ id: `c${i}`, loaded: true }));
  const handler = createRemoteCommandHandler({
    getConversations: () => [open, idle, ...many],
    getActiveConversation: () => open,
    isReady: () => options.ready ?? true,
    ensureLoaded: async (conv: Conversation) => {
      if (options.loadError) conv.loadError = options.loadError;
      else conv.loaded = true;
    },
    publish: (conv, opts) => { published.push(`${conv.id}:${conv.loaded}:${opts?.force ?? false}`); },
    submit: async (conv, text) => { submitted.push(`${conv.id}:${text}`); return true; },
    stop: () => {},
    answerApproval: (conv, id, allow) => { approvals.push(`${conv.id}:${id}:${allow}`); return true; },
    answerQuestion: async () => true,
    dismissQuestion: async () => true,
    updateHostName: async () => {},
  });
  const run = (type: HostCommand['type'], payload: Record<string, unknown>) => handler.handle('hp', { type, payload });
  return { handler, run, open, idle, published, submitted, approvals };
}

describe('Phone command handler', () => {
  test('opening an idle chat loads its history and publishes it, even when no CLI is ready', async () => {
    const { run, published, handler } = setup({ ready: false });
    expect((await run('open_conversation', { conversationId: 'idle' })).ok).toBe(true);
    expect(published).toEqual(['idle:true:true']);
    expect(handler.watchedIds().has('idle')).toBe(true);
    expect((await run('send_message', { conversationId: 'idle', text: 'halo' })).ok).toBe(false);
  });

  test('a failed load is reported and still published, so the phone can show the reason', async () => {
    const { run, published } = setup({ loadError: 'Rusak' });
    expect(await run('open_conversation', { conversationId: 'idle' })).toEqual({ ok: false, message: 'Rusak' });
    expect(published).toEqual(['idle:false:true']);
  });

  test('an unknown chat ID never falls back to the chat open on this Mac', async () => {
    const { run, submitted, approvals } = setup();
    expect((await run('send_message', { conversationId: 'gone', text: 'halo' })).ok).toBe(false);
    expect((await run('approve', { conversationId: 'gone', approvalId: 'a1' })).ok).toBe(false);
    expect(submitted).toEqual([]);
    expect(approvals).toEqual([]);
  });

  test('sends to the requested chat and rejects empty or oversized text', async () => {
    const { run, submitted } = setup();
    expect((await run('send_message', { conversationId: 'idle', text: ' halo ' })).ok).toBe(true);
    expect((await run('send_message', { conversationId: 'idle', text: '  ' })).ok).toBe(false);
    expect((await run('send_message', { conversationId: 'idle', text: 'x'.repeat(20_001) })).ok).toBe(false);
    expect(submitted).toEqual(['idle:halo']);
  });

  test('archived chats stay closed and only the latest six opened chats are watched', async () => {
    const { run, idle, handler } = setup();
    idle.archived = true;
    expect((await run('open_conversation', { conversationId: 'idle' })).ok).toBe(false);
    for (let i = 0; i < 8; i++) await run('open_conversation', { conversationId: `c${i}` });
    expect([...handler.watchedIds()]).toEqual(['c2', 'c3', 'c4', 'c5', 'c6', 'c7']);
  });
});
