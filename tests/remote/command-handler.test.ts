import { describe, expect, test } from 'bun:test';
import type { HostCommand } from '../../src/core/remote/host-manager.js';
import { createRemoteCommandHandler, type RemoteCommandHandlerOptions } from '../../src/ui/remote-command-handler.js';
import { createConversation, type ChatMessage, type Conversation } from '../../src/ui/state.js';

const NEW_ID = '7d0f8a52-3c1e-4b7a-9d55-0a1b2c3d4e5f';

function setup(options: {
  ready?: boolean; loadError?: string; submit?: 'reject' | 'throw'; gate?: Promise<void>; keepsChat?: boolean; multiFolder?: boolean;
  retry?: 'confirm' | 'reject';
  takeUpload?: RemoteCommandHandlerOptions['takeUpload'];
  openArtifact?: RemoteCommandHandlerOptions['openArtifact'];
  browserSnapshot?: RemoteCommandHandlerOptions['browserSnapshot'];
  now?: () => number;
} = {}) {
  const open = createConversation({ id: 'open', loaded: true });
  const idle = createConversation({ id: 'idle', loaded: false });
  const published: string[] = [];
  const submitted: string[] = [];
  const approvals: string[] = [];
  const created: Conversation[] = [];
  const discarded: string[] = [];
  const queueActions: string[] = [];
  const quotaReads: string[] = [];
  const retried: string[] = [];
  const attached: string[] = [];
  let pinChanges = 0;
  const many = Array.from({ length: 8 }, (_, i) => createConversation({ id: `c${i}`, loaded: true }));
  const handler = createRemoteCommandHandler({
    getConversations: () => [open, idle, ...many, ...created],
    getActiveConversation: () => open,
    isReady: () => options.ready ?? true,
    ensureLoaded: async (conv: Conversation) => {
      if (options.loadError) conv.loadError = options.loadError;
      else conv.loaded = true;
    },
    publish: (conv, opts) => { published.push(`${conv.id}:${conv.loaded}:${opts?.force ?? false}`); },
    takeUpload: options.takeUpload,
    openArtifact: options.openArtifact,
    browserSnapshot: options.browserSnapshot,
    now: options.now,
    submit: async (conv, text, files, clientKey) => {
      await options.gate;
      if (options.submit === 'throw') throw new Error('gagal');
      if (options.submit === 'reject') return false;
      submitted.push(`${conv.id}:${text}`);
      if (files) attached.push(`${conv.id}:${files.map(file => file.content).join(',')}:${clientKey}`);
      return true;
    },
    retry: async (conv, message, onNeedsConfirmation) => {
      retried.push(`${conv.id}:${message.id}:${conv.loaded}`);
      if (options.retry === 'confirm') onNeedsConfirmation();
      if (options.retry) return false;
      message.status = 'superseded';
      return true;
    },
    stop: () => {},
    answerApproval: (conv, id, allow) => { approvals.push(`${conv.id}:${id}:${allow}`); return true; },
    answerQuestion: async () => true,
    dismissQuestion: async () => true,
    updateHostName: async () => {},
    hasProject: id => id === 'p1',
    canUseWorktree: async id => id === 'p1',
    hasMultipleFolders: () => options.multiFolder ?? false,
    runQueueAction: async (conv, action, itemId) => { queueActions.push(`${conv.id}:${action}:${itemId}`); return { ok: true }; },
    createChat: async (projectId, id) => {
      const conv = createConversation({ id, projectId });
      created.push(conv);
      return conv;
    },
    discardChat: conv => { discarded.push(conv.id); if (!options.keepsChat) created.splice(created.indexOf(conv), 1); },
    parseModel: payload => payload.agent === 'codex' && payload.model === 'gpt'
      ? { agent: 'codex', model: 'gpt', effort: 'high' } : null,
    setModel: (conv, choice) => { conv.activeAgent = choice.agent; conv.activeModel = choice.model; conv.activeEffort = choice.effort; },
    setPermission: async (conv, permission) => { conv.activePermission = permission ?? 'edit'; conv.permissionOverride = permission !== null; },
    manageChats: {
      async rename(id, title) {
        if (id === 'idle') idle.title = title;
      },
      async pin(id, pinned) {
        if (id === 'idle' && Boolean(idle.pinned) !== pinned) {
          pinChanges++;
          idle.pinned = pinned;
        }
      },
      async archive(id) {
        if (id === 'idle') idle.archived = true;
      },
    },
    refreshQuota: () => { quotaReads.push('read'); },
  });
  const run = (type: HostCommand['type'], payload: Record<string, unknown>) => handler.handle('hp', { type, payload });
  return { handler, run, open, idle, published, submitted, attached, approvals, created, discarded, queueActions, quotaReads, retried, pinChanges: () => pinChanges };
}

function failedMessage(status: ChatMessage['status'] = 'error'): ChatMessage {
  return { id: 'm1', role: 'assistant', createdAt: 1, status, error: { message: 'Gagal.' } };
}

describe('Phone command handler', () => {
  test('captures browser snapshots with per-phone cooldown and no fallback chat', async () => {
    let clock = 10_000;
    const seen: string[] = [];
    let nextResult: { title: string; takenAt: number } | null = { title: 'Dashboard', takenAt: clock };
    const { handler } = setup({
      now: () => clock,
      browserSnapshot: async (device, id, conv) => {
        seen.push(`${device}:${id}:${conv.id}`);
        return nextResult;
      },
    });
    const transferId = 'b'.repeat(32);
    const runAs = (device: string, payload: Record<string, unknown>) => handler.handle(device, { type: 'browser_snapshot', payload });

    expect((await runAs('hp1', { conversationId: 'missing', transferId })).ok).toBe(false);
    expect((await runAs('hp1', { transferId })).ok).toBe(false);
    expect((await runAs('hp1', { conversationId: 'idle', transferId: 'bad' })).ok).toBe(false);

    const first = await runAs('hp1', { conversationId: 'idle', transferId });
    expect(first).toEqual({ ok: true, message: JSON.stringify({ title: 'Dashboard', takenAt: 10_000 }) });

    // Cooldown applies per phone: hp1 is blocked for 2s, hp2 may request immediately.
    const blocked = await runAs('hp1', { conversationId: 'idle', transferId });
    expect(blocked).toEqual({ ok: false, message: 'Tunggu 2 detik sebelum memperbarui lagi.' });
    expect((await runAs('hp2', { conversationId: 'idle', transferId })).ok).toBe(true);

    clock += 2_000;
    nextResult = null;
    expect(await runAs('hp1', { conversationId: 'idle', transferId })).toEqual({
      ok: false, message: 'Belum ada halaman yang dibuka di chat ini.',
    });
    expect(seen).toEqual([`hp1:${transferId}:idle`, `hp2:${transferId}:idle`, `hp1:${transferId}:idle`]);
  });

  test('loads artifacts from the specified chat and message for the requesting phone', async () => {
    const opens: string[] = [];
    const { run, idle } = setup({ openArtifact: async (device, id, conv, message, path) => {
      opens.push(`${device}:${id}:${conv.id}:${conv.loaded}:${message.id}:${path}`);
      return true;
    } });
    const payload = { conversationId: 'idle', messageId: 'm1', path: '/project/report.md', transferId: 'f'.repeat(32) };
    expect((await run('open_artifact', payload)).ok).toBe(false);
    idle.messages.push(failedMessage('done'));
    expect((await run('open_artifact', { ...payload, conversationId: undefined })).ok).toBe(false);
    expect((await run('open_artifact', { ...payload, conversationId: 'open' })).ok).toBe(false);
    expect((await run('open_artifact', payload)).ok).toBe(true);
    expect(opens).toEqual([`hp:${payload.transferId}:idle:true:m1:/project/report.md`]);
  });

  test('sends validated attachments to an existing or new chat with a scoped retry key', async () => {
    const downloads: string[] = [];
    const { run, attached } = setup({ takeUpload: async (device, id) => {
      downloads.push(`${device}:${id}`);
      return new TextEncoder().encode('contoh').buffer;
    } });
    const id = 'f'.repeat(32);
    const attachmentRequest = 'a'.repeat(32);
    const attachmentIds = [{ id, name: 'contoh.txt' }];
    const payload = { conversationId: 'idle', text: '', attachmentIds, attachmentRequest };
    expect((await run('send_message', { ...payload, conversationId: undefined })).ok).toBe(false);
    expect((await run('send_message', { ...payload, questionMessageId: 'q1' })).ok).toBe(false);
    expect((await run('send_message', { ...payload, attachmentRequest: null })).ok).toBe(false);
    expect(downloads).toEqual([]);
    expect((await run('send_message', payload)).ok).toBe(true);
    expect((await run('new_chat', { ...payload, conversationId: NEW_ID })).ok).toBe(true);
    expect((await run('new_chat', { ...payload, conversationId: NEW_ID })).ok).toBe(false);
    expect(downloads).toEqual([`hp:${id}`, `hp:${id}`]);
    expect(attached).toEqual([`idle:contoh:remote:hp:idle:${attachmentRequest}`, `${NEW_ID}:contoh:remote:hp:${NEW_ID}:${attachmentRequest}`]);
  });

  test('opening an idle chat loads its history and publishes it, even when no CLI is ready', async () => {
    const { run, published, handler } = setup({ ready: false });
    expect((await run('open_conversation', { conversationId: 'idle' })).ok).toBe(true);
    expect(published).toEqual(['idle:true:true']);
    expect(handler.watchedIds().has('idle')).toBe(true);
    expect((await run('send_message', { conversationId: 'idle', text: 'halo' })).ok).toBe(false);
  });

  test('renames only the named chat and enforces the trimmed title length', async () => {
    const { run, idle, open } = setup();
    expect((await run('rename_chat', { conversationId: 'idle', title: '  Rencana  ' })).ok).toBe(true);
    for (const title of [' ', 'x'.repeat(121), 10]) {
      expect((await run('rename_chat', { conversationId: 'idle', title })).ok).toBe(false);
    }
    expect((await run('rename_chat', { title: 'Rencana' })).ok).toBe(false);
    expect(idle.title).toBe('Rencana');
    expect(open.title).not.toBe('Rencana');
  });

  test('accepts repeated pin requests for the same final state and rejects malformed state', async () => {
    const { run, idle, open, pinChanges } = setup();
    const pin = { conversationId: 'idle', pinned: true };
    const results = await Promise.all([run('pin_chat', pin), run('pin_chat', pin)]);
    expect(results.every(result => result.ok)).toBe(true);
    expect(idle.pinned).toBe(true);
    expect(open.pinned).toBeFalsy();
    expect(pinChanges()).toBe(1);
    expect((await run('pin_chat', { ...pin, pinned: 'false' })).ok).toBe(false);
    expect((await run('pin_chat', { ...pin, pinned: false })).ok).toBe(true);
    expect(idle.pinned).toBe(false);
  });

  test('archives the requested chat and drops it from watched history', async () => {
    const { run, handler, idle, open } = setup();
    await run('open_conversation', { conversationId: 'idle' });
    expect((await run('archive_chat', { conversationId: 'idle' })).ok).toBe(true);
    expect(idle.archived).toBe(true);
    expect(open.archived).toBeFalsy();
    expect(handler.watchedIds().has('idle')).toBe(false);
    expect((await run('archive_chat', { conversationId: 'missing' })).ok).toBe(false);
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

  test('loads and retries only the requested background chat even if the open chat has the same message ID', async () => {
    const { run, idle, open, handler, retried, published } = setup();
    idle.messages.push(failedMessage());
    open.messages.push(failedMessage());
    const payload = { conversationId: 'idle', messageId: 'm1' };
    expect(await run('retry_message', payload)).toEqual({ ok: true });
    expect(idle.messages[0]?.status).toBe('superseded');
    expect(open.messages[0]?.status).toBe('error');
    expect((await run('retry_message', payload)).ok).toBe(false);
    expect(retried).toEqual(['idle:m1:true']);
    expect(published).toEqual(['idle:true:true']);
    expect(handler.watchedIds().has('idle')).toBe(true);
  });

  test('refuses missing chat/message IDs and messages that have not failed', async () => {
    const { run, idle, open, retried } = setup();
    idle.messages.push(failedMessage('done'));
    open.messages.push(failedMessage());
    for (const payload of [
      { conversationId: 'idle', messageId: 'm1' },
      { conversationId: 'idle', messageId: 'missing' },
      { conversationId: 'idle' },
      { conversationId: 'missing', messageId: 'm1' },
      { conversationId: '   ', messageId: 'm1' },
      { messageId: 'm1' },
    ]) {
      expect((await run('retry_message', payload)).ok).toBe(false);
    }
    expect(retried).toEqual([]);
  });

  test('reports Mac confirmation only if the queue requested it', async () => {
    const confirmed = setup({ retry: 'confirm' });
    const rejected = setup({ retry: 'reject' });
    const payload = { conversationId: 'idle', messageId: 'm1' };
    for (const fixture of [confirmed, rejected]) fixture.idle.messages.push(failedMessage());
    expect(await confirmed.run('retry_message', payload)).toEqual({
      ok: false, message: 'Percobaan ini perlu dikonfirmasi di Mac.',
    });
    expect(await rejected.run('retry_message', payload)).toEqual({
      ok: false, message: 'Gagal mengantrekan percobaan ulang.',
    });
  });

  test('archived chats stay closed and only the latest six opened chats are watched', async () => {
    const { run, idle, handler } = setup();
    idle.archived = true;
    expect((await run('open_conversation', { conversationId: 'idle' })).ok).toBe(false);
    for (let i = 0; i < 8; i++) await run('open_conversation', { conversationId: `c${i}` });
    expect([...handler.watchedIds()]).toEqual(['c2', 'c3', 'c4', 'c5', 'c6', 'c7']);
  });

  test('starts a new chat with the chosen project and model, once per ID', async () => {
    const { run, created, submitted, handler } = setup();
    const payload = { conversationId: NEW_ID, projectId: 'p1', text: 'halo', agent: 'codex', model: 'gpt', effort: 'high' };
    expect((await run('new_chat', payload)).ok).toBe(true);
    expect(created[0]).toMatchObject({ id: NEW_ID, projectId: 'p1', activeAgent: 'codex', activeModel: 'gpt' });
    expect(submitted).toEqual([`${NEW_ID}:halo`]);
    expect(handler.watchedIds().has(NEW_ID)).toBe(true);
    expect((await run('new_chat', payload)).ok).toBe(false);
    expect(created).toHaveLength(1);
  });

  test('refuses a new chat with a bad ID, an unregistered project or an unknown model', async () => {
    const { run, created } = setup();
    const base = { conversationId: NEW_ID, text: 'halo' };
    expect((await run('new_chat', { ...base, conversationId: '../x' })).ok).toBe(false);
    expect((await run('new_chat', { ...base, projectId: '/etc' })).ok).toBe(false);
    expect((await run('new_chat', { ...base, agent: 'codex', model: 'other' })).ok).toBe(false);
    expect((await run('new_chat', { ...base, text: ' ' })).ok).toBe(false);
    expect(created).toEqual([]);
  });

  test.each(['reject', 'throw'] as const)('leaves no empty chat when the first message fails (%s)', async submit => {
    const { run, created, discarded, handler } = setup({ submit });
    expect((await run('new_chat', { conversationId: NEW_ID, text: 'halo' })).ok).toBe(false);
    expect(created).toEqual([]);
    expect(discarded).toEqual([NEW_ID]);
    expect(handler.watchedIds().has(NEW_ID)).toBe(false);
  });

  test('changes the model of a chat only to one the Mac offers', async () => {
    const { run, idle } = setup();
    expect((await run('set_model', { conversationId: 'idle', agent: 'codex', model: 'other' })).ok).toBe(false);
    expect((await run('set_model', { conversationId: 'idle', agent: 'codex', model: 'gpt', effort: 'high' })).ok).toBe(true);
    expect(idle).toMatchObject({ activeAgent: 'codex', activeModel: 'gpt', activeEffort: 'high' });
  });

  test('changes the permission of one chat, and only to a known preset', async () => {
    const { run, open, idle, published } = setup();
    for (const permission of [undefined, '', 'full', 'bypass', true]) {
      expect((await run('set_permission', { conversationId: 'idle', permission })).ok).toBe(false);
    }
    expect((await run('set_permission', { conversationId: 'gone', permission: 'edit' })).ok).toBe(false);
    expect(published).toEqual([]);
    const before = open.activePermission;
    expect((await run('set_permission', { conversationId: 'idle', permission: 'read-only' })).ok).toBe(true);
    expect(idle).toMatchObject({ loaded: true, activePermission: 'read-only', permissionOverride: true });
    expect(open.activePermission).toBe(before);
    expect(published).toEqual(['idle:true:true']);
    expect((await run('set_permission', { conversationId: 'idle', permission: null })).ok).toBe(true);
    expect(idle.permissionOverride).toBe(false);
  });

  test('a new chat starts with the permission chosen on the phone', async () => {
    const { run, created, submitted } = setup();
    expect((await run('new_chat', { conversationId: NEW_ID, text: 'halo', permission: 'full' })).ok).toBe(false);
    expect(created).toEqual([]);
    expect((await run('new_chat', { conversationId: NEW_ID, text: 'halo', permission: 'read-only' })).ok).toBe(true);
    expect(created[0]).toMatchObject({ activePermission: 'read-only', permissionOverride: true });
    expect(submitted).toHaveLength(1);
  });

  test('reads the quota again on request', async () => {
    const { run, quotaReads } = setup();
    expect((await run('refresh_quota', {})).ok).toBe(true);
    expect(quotaReads).toHaveLength(1);
  });

  test('remembers how much history was requested, within bounds', async () => {
    const { run, handler } = setup();
    await run('open_conversation', { conversationId: 'idle' });
    expect(handler.limitFor('idle')).toBe(20);
    await run('open_conversation', { conversationId: 'idle', limit: 50 });
    expect(handler.limitFor('idle')).toBe(50);
    await run('open_conversation', { conversationId: 'idle', limit: 9_999 });
    expect(handler.limitFor('idle')).toBe(80);
  });
});

describe('Queue and worktree commands', () => {
  test('queue actions reach only the named chat and republish it', async () => {
    const { run, queueActions, published } = setup();
    expect((await run('queue_action', { conversationId: 'idle', action: 'cancel', itemId: 't1' })).ok).toBe(true);
    expect((await run('queue_action', { conversationId: 'gone', action: 'cancel', itemId: 't1' })).ok).toBe(false);
    expect((await run('queue_action', { conversationId: 'idle', action: 'wipe' })).ok).toBe(false);
    expect(queueActions).toEqual(['idle:cancel:t1']);
    expect(published).toEqual(['idle:true:true']);
  });

  test('a new chat gets a worktree only when the phone asks and the project is a Git project', async () => {
    const chosen = setup();
    expect((await chosen.run('new_chat', { conversationId: NEW_ID, projectId: 'p1', text: 'halo', worktree: true })).ok).toBe(true);
    expect(chosen.created[0]?.workdirMode).toBe('worktree');
    const plain = setup();
    await plain.run('new_chat', { conversationId: NEW_ID, projectId: 'p1', text: 'halo' });
    expect(plain.created[0]?.workdirMode).not.toBe('worktree');
    const noProject = setup();
    expect(await noProject.run('new_chat', { conversationId: NEW_ID, text: 'halo', worktree: true }))
      .toEqual({ ok: false, message: 'Worktree hanya tersedia untuk proyek Git.' });
    expect(noProject.created).toEqual([]);
  });

  test('a worktree for a project with several folders is refused instead of using the first repo', async () => {
    const { run, created } = setup({ multiFolder: true });
    expect(await run('new_chat', { conversationId: NEW_ID, projectId: 'p1', text: 'halo', worktree: true }))
      .toEqual({ ok: false, message: 'Worktree untuk proyek multi-folder belum didukung dari remote. Mulai chat ini di Mac.' });
    expect(created).toEqual([]);
  });

  test('a stored chat whose worktree failed stays open for another try', async () => {
    const { run, handler } = setup({ submit: 'throw', keepsChat: true });
    const result = await run('new_chat', { conversationId: NEW_ID, projectId: 'p1', text: 'halo', worktree: true });
    expect(result).toEqual({ ok: false, message: 'Worktree belum bisa dibuat di Mac. Coba kirim lagi.' });
    expect(handler.watchedIds().has(NEW_ID)).toBe(true);
  });

  test('a second message waits until the new chat is ready', async () => {
    let release = () => {};
    const { run, submitted } = setup({ gate: new Promise<void>(resolve => { release = resolve; }) });
    const starting = run('new_chat', { conversationId: NEW_ID, projectId: 'p1', text: 'satu', worktree: true });
    await new Promise(resolve => setImmediate(resolve));
    expect((await run('send_message', { conversationId: NEW_ID, text: 'dua' })).ok).toBe(false);
    release();
    expect((await starting).ok).toBe(true);
    expect(submitted).toEqual([`${NEW_ID}:satu`]);
  });
});
