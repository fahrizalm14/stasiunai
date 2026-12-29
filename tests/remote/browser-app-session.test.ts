import { expect, test } from 'bun:test';
import { buildConversationSnapshot, type RemoteConversationSnapshot } from '../../src/core/remote/conversation-snapshot.js';
import type { HostCommand } from '../../src/core/remote/host-manager.js';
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

async function withPhone(task: (phone: Phone) => Promise<void>, readSnapshot?: () => RemoteConversationSnapshot): Promise<void> {
  const origin = 'https://mac.example';
  const sockets: FakeSocket[] = [];
  const commands: HostCommand[] = [];
  const timers = new Map<number, () => void>();
  let nextTimer = 1;
  let refusal: { status: number; code: string } | null = null;
  const setTimer = (run: () => void) => { timers.set(nextTimer, run); return nextTimer++; };
  const clearTimer = (id: number) => { timers.delete(id); };
  const fakeWindow = Object.assign(new EventTarget(), {
    location: { origin, hash: '', pathname: '/', search: '', href: `${origin}/` },
    localStorage: fakeStorage({ [deviceStorageKey(origin)]: JSON.stringify({ deviceId: 'hp', deviceToken: 'd' }) }),
    sessionStorage: fakeStorage({ [sessionStorageKey(origin)]: 's' }),
    setTimeout: setTimer, clearTimeout: clearTimer,
    matchMedia: () => Object.assign(new EventTarget(), { matches: false }),
  });
  const fetchFake = async (input: string, init?: RequestInit) => {
    if (refusal) return Response.json({ code: refusal.code, message: 'Ditolak.' }, { status: refusal.status });
    if (String(input).endsWith('/remote/ws-ticket')) return Response.json({ ticket: 't' });
    if (String(input).endsWith('/remote/command') && typeof init?.body === 'string') {
      const command = JSON.parse(init.body) as HostCommand;
      if (command.type === 'retry_message') commands.push(command);
      return Response.json({ ok: true, accepted: true });
    }
    const snapshot = readSnapshot?.();
    if (snapshot && String(input).endsWith(`/remote/conversations/${snapshot.id}`)) {
      return Response.json({ conversation: snapshot });
    }
    return Response.json({
      host: { name: 'Mac' },
      workspace: {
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
