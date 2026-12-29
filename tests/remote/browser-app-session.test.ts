import { expect, test } from 'bun:test';
import { buildConversationSnapshot, type RemoteConversationSnapshot } from '../../src/core/remote/conversation-snapshot.js';
import type { HostCommand, HostWorkspaceSnapshot } from '../../src/core/remote/host-manager.js';
import { agyStepInfo, claudeStepInfo, codexStepInfo, sanitizeStepInfo } from '../../src/core/step-info.js';
import { mountRemoteBrowserApp } from '../../src/ui/remote-browser-app.js';
import { deviceStorageKey, sessionStorageKey } from '../../src/ui/remote-browser-storage.js';
import { createConversation } from '../../src/ui/state.js';
import { requireElement, requireMatch, withDOM, type TestElement } from '../ui/dom-fixture.js';

/** A few event loop turns, enough for the fake responses to be read. */
const settle = async () => { for (let i = 0; i < 5; i++) await Bun.sleep(0); };

function fakeStorage(entries: Record<string, string> = {}) {
  const map = new Map(Object.entries(entries));
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => { map.set(key, value); },
    removeItem: (key: string) => { map.delete(key); },
  };
}

class FakeSocket extends EventTarget {
  close(): void {}
}

interface Phone {
  root: TestElement;
  sockets: FakeSocket[];
  commands: HostCommand[];
  /** Answer of the Mac to every request from now on. */
  refuse: (status: number, code: string) => void;
  /** Everything that could start a reconnect: network back, page visible, and any timer left behind. */
  wake: () => Promise<void>;
}

async function withPhone(
  task: (phone: Phone) => Promise<void>,
  readSnapshot?: (id: string) => RemoteConversationSnapshot | undefined,
  readWorkspace?: () => HostWorkspaceSnapshot,
): Promise<void> {
  const origin = 'https://mac.example';
  const sockets: FakeSocket[] = [];
  const commands: HostCommand[] = [];
  const timers = new Map<number, () => void>();
  let nextTimer = 1;
  let historyDepth = 0;
  let refusal: { status: number; code: string } | null = null;
  const setTimer = (run: () => void) => { timers.set(nextTimer, run); return nextTimer++; };
  const clearTimer = (id: number) => { timers.delete(id); };
  const fakeWindow = Object.assign(new EventTarget(), {
    location: { origin, hash: '', pathname: '/', search: '', href: `${origin}/` },
    localStorage: fakeStorage({ [deviceStorageKey(origin)]: JSON.stringify({ deviceId: 'hp', deviceToken: 'd' }) }),
    sessionStorage: fakeStorage({ [sessionStorageKey(origin)]: 's' }),
    setTimeout: setTimer, clearTimeout: clearTimer,
    matchMedia: () => Object.assign(new EventTarget(), { matches: false }),
    history: {
      pushState: () => { historyDepth++; },
      back: () => {
        if (historyDepth === 0) throw new Error('Cannot go back to the previous page');
        historyDepth--;
        fakeWindow.dispatchEvent(new Event('popstate'));
      },
    },
  });
  const fetchFake = async (input: string, init?: RequestInit) => {
    if (refusal) return Response.json({ code: refusal.code, message: 'Ditolak.' }, { status: refusal.status });
    if (String(input).endsWith('/remote/ws-ticket')) return Response.json({ ticket: 't' });
    if (String(input).endsWith('/remote/command') && typeof init?.body === 'string') {
      const command = JSON.parse(init.body) as HostCommand;
      if (command.type !== 'open_conversation') commands.push(command);
      return Response.json({ ok: true, accepted: true });
    }
    const id = String(input).split('/remote/conversations/')[1];
    if (id) {
      const snapshot = readSnapshot?.(id);
      return snapshot?.id === id ? Response.json({ conversation: snapshot }) : new Response(null, { status: 404 });
    }
    const snapshot = readSnapshot?.('');
    return Response.json({
      host: { name: 'Mac' },
      workspace: readWorkspace?.() ?? {
        projects: [], conversations: snapshot ? [{ id: snapshot.id, title: snapshot.title }] : [], cliStatus: {},
        settings: { defaultAgent: 'claude', defaultCwd: '/tmp', hostName: 'Mac' },
      },
    });
  };
  await withDOM(async root => {
    Object.assign(document, { visibilityState: 'visible', body: document.createElement('div') });
    mountRemoteBrowserApp(root);
    await settle();
    expect(sockets).toHaveLength(1);
    sockets[0]!.dispatchEvent(new Event('open'));
    await task({
      root, sockets, commands,
      refuse: (status, code) => { refusal = { status, code }; },
      async wake() {
        refusal = null;
        // Timers first: running them after the events would also fire the new attempt's own timeout.
        const left = [...timers.values()];
        timers.clear();
        for (const run of left) run();
        await settle();
        fakeWindow.dispatchEvent(new Event('online'));
        document.dispatchEvent(new Event('visibilitychange'));
        await settle();
      },
    });
  }, {
    window: fakeWindow, fetch: fetchFake,
    WebSocket: class extends FakeSocket { constructor() { super(); sockets.push(this); } },
  });
}

test('pressing disconnect ends the connection for good', () => withPhone(async phone => {
  requireMatch(phone.root, 'button', el => el.getAttribute('aria-label') === 'Putuskan koneksi').dispatchEvent(new Event('click'));
  await settle();
  await phone.wake();
  expect(phone.sockets).toHaveLength(1);
}));

test('retry stays disabled after HTTP acceptance until the Mac acknowledges it', async () => {
  const chat = createConversation({ id: 'background', loaded: true });
  chat.messages = [{
    id: 'failed', role: 'assistant', text: '', status: 'error', createdAt: 1,
    error: { message: 'Gagal.' }, retryContext: { agent: 'claude', cwd: '/tmp', prompt: 'private retry context' },
  }];
  await withPhone(async ({ root, sockets, commands }) => {
    const retry = requireElement<HTMLButtonElement>(root, '.msg-error-retry');
    const acknowledge = (result: { ok: boolean; message?: string }) => {
      sockets[0]!.dispatchEvent(new MessageEvent('message', {
        data: JSON.stringify({ type: 'command_ack', commandId: commands.at(-1)?.id, ...result }),
      }));
    };
    expect(retry.hidden).toBe(false);
    expect(retry.disabled).toBe(false);
    retry.dispatchEvent(new Event('click'));
    retry.dispatchEvent(new Event('click'));
    await settle();
    expect(commands).toHaveLength(1);
    expect(commands[0]).toMatchObject({ type: 'retry_message', payload: { conversationId: 'background', messageId: 'failed' } });
    expect(retry.disabled).toBe(true);

    acknowledge({ ok: false, message: 'Percobaan ini perlu dikonfirmasi di Mac.' });
    await settle();
    expect(retry.disabled).toBe(false);
    requireMatch(document.body, '.toast-text', el => el.textContent === 'Percobaan ini perlu dikonfirmasi di Mac.');

    retry.dispatchEvent(new Event('click'));
    chat.messages[0]!.status = 'superseded';
    chat.messages[0]!.error = null;
    acknowledge({ ok: true });
    await settle();
    expect(commands).toHaveLength(2);
    expect(retry.hidden).toBe(true);
  }, () => {
    const snapshot = buildConversationSnapshot(chat);
    expect(JSON.stringify(snapshot)).not.toContain('private retry context');
    return snapshot;
  });
});

test('retry is hidden when an older Mac does not advertise it', async () => {
  const chat = createConversation({ id: 'legacy', loaded: true });
  chat.messages = [{ id: 'failed', role: 'assistant', status: 'error', createdAt: 1, error: { message: 'Gagal.' } }];
  const snapshot = buildConversationSnapshot(chat);
  delete snapshot.messages[0]!.canRetry;
  await withPhone(async ({ root, commands }) => {
    const retry = requireElement<HTMLButtonElement>(root, '.msg-error-retry');
    expect(retry.hidden).toBe(true);
    retry.dispatchEvent(new Event('click'));
    expect(commands).toHaveLength(0);
  }, () => snapshot);
});

test('chat search, rename, pin and confirmed archive stay scoped to the selected chat', async () => {
  const alpha = createConversation({ id: 'alpha', title: 'Perbaiki login', loaded: true });
  const beta = createConversation({ id: 'beta', title: 'Dokumentasi', loaded: true });
  const workspace: HostWorkspaceSnapshot = {
    projects: [], conversations: [alpha, beta], cliStatus: {},
    settings: { hostName: 'Mac', defaultAgent: 'claude', defaultCwd: '/tmp', manageChats: true },
  };
  await withPhone(async ({ root, sockets, commands }) => {
    const search = requireElement<HTMLInputElement>(root, '.remote-chat-search');
    search.value = ' LOGIN ';
    search.dispatchEvent(new Event('input'));
    expect(root.querySelectorAll('.conv-item')).toHaveLength(1);
    const menu = (label: string) => {
      requireElement(root, '.item-menu-btn').dispatchEvent(new Event('click'));
      expect(root.querySelectorAll('.popover-item').map(item => item.textContent)).toEqual(['Ganti nama', 'Sematkan', 'Arsipkan']);
      requireMatch(root, '.popover-item', el => el.textContent === label).dispatchEvent(new Event('click'));
    };

    menu('Ganti nama');
    const rename = requireElement(root, '.editor-modal-form');
    requireElement<HTMLInputElement>(rename, '.editor-modal-input').value = ' Login baru ';
    rename.dispatchEvent(new Event('submit'));
    await settle();
    expect(commands[0]).toMatchObject({ type: 'rename_chat', payload: { conversationId: 'alpha', title: 'Login baru' } });

    menu('Sematkan');
    await settle();
    expect(commands[1]).toMatchObject({ type: 'pin_chat', payload: { conversationId: 'alpha', pinned: true } });

    menu('Arsipkan');
    expect(commands).toHaveLength(2);
    requireMatch(root, 'button', el => el.textContent === 'Arsipkan').dispatchEvent(new Event('click'));
    await settle();
    expect(commands[2]).toMatchObject({ type: 'archive_chat', payload: { conversationId: 'alpha' } });

    workspace.conversations = [beta];
    sockets[0]!.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ type: 'workspace_updated' }) }));
    await settle();
    expect(root.querySelectorAll('.conv-item')).toHaveLength(0);
    search.value = '';
    search.dispatchEvent(new Event('input'));
    expect(requireElement(root, '.conv-item').getAttribute('aria-current')).toBe('page');
    expect(requireElement(root, '.conv-title').textContent).toBe('Dokumentasi');
  }, id => id === alpha.id ? buildConversationSnapshot(alpha) : id === beta.id ? buildConversationSnapshot(beta) : undefined, () => workspace);
});

test('the phone renders the selected turn and file with adapter diffs, handles clipping, and goes back to chat', async () => {
  const chat = createConversation({ id: 'diffs', loaded: true });
  const longText = Array.from({ length: 100 }, (_, index) => `line-${index}`).join('\n');
  const steps = [
    claudeStepInfo('Edit', { file_path: 'shared.ts', old_string: 'before', new_string: '<script>after</script>' }),
    sanitizeStepInfo(codexStepInfo({ type: 'file_change', changes: [
      { path: 'shared.ts', kind: 'update', diff: '@@ -1 +1 @@\n-codex-before\n+codex-after' },
      { path: 'removed.ts', kind: 'delete', diff: '@@ -1 +0,0 @@\n-removed' },
    ] })),
    agyStepInfo('write_file', { TargetFile: 'created.ts', CodeContent: longText }),
    codexStepInfo({ type: 'file_change', changes: [{ path: 'no-lines.ts', kind: 'update' }] }),
  ];
  chat.messages = steps.map((info, index) => ({
    id: `turn-${index}`, role: 'assistant', text: 'Selesai.', status: 'done', createdAt: index + 1,
    steps: [{ id: `step-${index}`, kind: 'file', state: 'done', title: 'Perubahan file', detail: '', info }],
  }));
  const snapshot = buildConversationSnapshot(chat);
  await withPhone(async ({ root }) => {
    const dialog = requireElement<HTMLDialogElement>(root, '.remote-diff');
    const close = requireMatch(root, 'button', el => el.textContent === 'Tutup');
    const note = requireElement(dialog, '.remote-diff-note');
    const body = requireElement(dialog, '.remote-diff-lines');
    const code = (type: 'add' | 'del') => requireElement(requireElement(body, `.diff-line-${type}`), '.diff-code').textContent;
    const open = (path: string) => requireMatch(root, '.turn-changes-name', el => el.textContent === path)
      .dispatchEvent(new Event('click'));

    open('shared.ts');
    expect(dialog.open).toBe(true);
    expect(code('add')).toBe('<script>after</script>');
    expect(code('del')).toBe('before');
    expect(note.hidden).toBe(true);
    window.history.back();
    expect(dialog.open).toBe(false);

    open('removed.ts');
    expect(code('del')).toBe('removed');
    expect(body.textContent).not.toContain('codex-after');
    close.dispatchEvent(new Event('click'));
    expect(dialog.open).toBe(false);

    open('created.ts');
    expect(body.querySelectorAll('.diff-line-add')).toHaveLength(80);
    expect(note.hidden).toBe(false);
    close.dispatchEvent(new Event('click'));

    open('no-lines.ts');
    expect(body.textContent).toBe('Rincian perubahan tidak tersedia.');
    expect(note.hidden).toBe(true);
    close.dispatchEvent(new Event('click'));
  }, () => snapshot);
});

for (const [name, status, code] of [['locked', 423, 'DEVICE_LOCKED'], ['revoked', 403, 'DEVICE_REVOKED']] as const) {
  test(`a ${name} device does not reconnect after the Mac closes its session`, () => withPhone(async phone => {
    phone.refuse(status, code);
    phone.sockets[0]!.dispatchEvent(new CloseEvent('close', { code: 4001 }));
    await settle();
    await phone.wake();
    expect(phone.sockets).toHaveLength(1);
  }));
}

test('an ordinary drop does reconnect, so the checks above mean something', () => withPhone(async phone => {
  phone.sockets[0]!.dispatchEvent(new CloseEvent('close', { code: 1006 }));
  await phone.wake();
  expect(phone.sockets.length).toBeGreaterThan(1);
}));

test('notification deep link (?chat=<id>) persists across PIN login and opens the target chat', async () => {
  const origin = 'https://mac.example';
  const alpha = createConversation({ id: 'alpha', title: 'Chat pertama', loaded: true });
  const beta = createConversation({ id: 'beta', title: 'Chat tujuan', loaded: true });
  const sockets: FakeSocket[] = [];
  const replaced: string[] = [];
  const sessionStore = fakeStorage();
  const fakeWindow = Object.assign(new EventTarget(), {
    location: { origin, hash: '', pathname: '/', search: '?chat=beta', href: `${origin}/?chat=beta` },
    localStorage: fakeStorage({ [deviceStorageKey(origin)]: JSON.stringify({ deviceId: 'hp', deviceToken: 'd' }) }),
    sessionStorage: sessionStore,
    setTimeout: (run: () => void) => { void run; return 1; },
    clearTimeout: () => {},
    matchMedia: () => Object.assign(new EventTarget(), { matches: false }),
    history: {
      pushState: () => {},
      back: () => {},
      replaceState: (_data: unknown, _unused: string, url?: string | URL | null) => {
        replaced.push(String(url));
        fakeWindow.location.search = '';
      },
    },
  });
  const fetchFake = async (input: string) => {
    const url = String(input);
    if (url.endsWith('/remote/auth/pin')) return Response.json({ ok: true, deviceId: 'hp', sessionToken: 's' });
    if (url.endsWith('/remote/ws-ticket')) return Response.json({ ticket: 't' });
    if (url.endsWith('/remote/command')) return Response.json({ ok: true, accepted: true });
    const id = url.split('/remote/conversations/')[1];
    if (id === 'alpha') return Response.json({ conversation: buildConversationSnapshot(alpha) });
    if (id === 'beta') return Response.json({ conversation: buildConversationSnapshot(beta) });
    return Response.json({
      host: { name: 'Mac' },
      workspace: {
        projects: [],
        conversations: [alpha, beta],
        cliStatus: {},
        settings: { defaultAgent: 'claude', defaultCwd: '/tmp', hostName: 'Mac' },
      },
    });
  };
  await withDOM(async root => {
    Object.assign(document, { visibilityState: 'visible', body: document.createElement('div') });
    mountRemoteBrowserApp(root);
    await settle();
    expect(replaced).toEqual(['/']);
    const pinInput = requireElement<HTMLInputElement>(root, '.remote-gate-pin');
    pinInput.value = '123456';
    requireElement(root, '.remote-gate-form').dispatchEvent(new Event('submit'));
    await settle();
    expect(requireElement(root, '.chat-topbar-title').textContent).toBe('Chat tujuan');
    const activeItem = requireMatch(root, '.conv-item', el => el.getAttribute('aria-current') === 'page');
    expect(requireElement(activeItem, '.conv-title').textContent).toBe('Chat tujuan');
  }, {
    window: fakeWindow,
    fetch: fetchFake,
    WebSocket: class extends FakeSocket { constructor() { super(); sockets.push(this); } },
  });
});
