import { expect, test } from 'bun:test';
import {
  isSafeChatId,
  parsePushPayload,
  sameOriginNotificationUrl,
} from '../../src/pwa/push-rules.js';
import {
  consumeChatIdFromLocation,
  createPendingChatStore,
  createRemoteNotificationControl,
  isOpenChatMessage,
  pendingChatStorageKey,
} from '../../src/ui/remote-notifications.js';
import { requireElement, withDOM, type TestElement } from '../ui/dom-fixture.js';

function fakeStorage(entries: Record<string, string> = {}) {
  const map = new Map(Object.entries(entries));
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => { map.set(key, value); },
    removeItem: (key: string) => { map.delete(key); },
  };
}

test('isSafeChatId accepts safe IDs and rejects traversal or control characters', () => {
  expect(isSafeChatId('chat-1_abc.2:3')).toBe(true);
  expect(isSafeChatId('')).toBe(false);
  expect(isSafeChatId('../secret')).toBe(false);
  expect(isSafeChatId('chat?x=1')).toBe(false);
  expect(isSafeChatId('chat\nnewline')).toBe(false);
  expect(isSafeChatId('a'.repeat(129))).toBe(false);
  expect(isSafeChatId(null)).toBe(false);
});

test('parsePushPayload keeps only title, status, tag, and safe chat route', () => {
  const parsed = parsePushPayload({
    title: '  Rilis\u0000 aplikasi  ',
    status: 'Selesai',
    conversationId: 'conv-42',
    eventId: 'evt-9',
    text: 'secret assistant answer',
    command: 'rm -rf /',
    file: '.env',
  });
  expect(parsed).toEqual({
    title: 'StasiunAI',
    body: 'Rilis aplikasi: Selesai',
    tag: 'event:evt-9',
    conversationId: 'conv-42',
    url: '/?chat=conv-42',
  });
  expect(JSON.stringify(parsed)).not.toContain('secret assistant answer');
  expect(JSON.stringify(parsed)).not.toContain('rm -rf');
  expect(JSON.stringify(parsed)).not.toContain('.env');

  const truncated = parsePushPayload({
    title: 'a'.repeat(200),
    status: 'b'.repeat(100),
    conversationId: '../bad',
  });
  expect(truncated.conversationId).toBeNull();
  expect(truncated.url).toBe('/');
  expect(truncated.body).toBe(`${'a'.repeat(120)}: ${'b'.repeat(60)}`);
  expect(truncated.tag).toBe(`stasiunai:${'b'.repeat(60)}`);

  const fallback = parsePushPayload(null);
  expect(fallback).toEqual({
    title: 'StasiunAI',
    body: 'Ada pembaruan dari agen.',
    tag: 'stasiunai:update',
    conversationId: null,
    url: '/',
  });
});

test('sameOriginNotificationUrl rejects cross-origin targets and preserves valid chat IDs', () => {
  const origin = 'https://mac.example';
  expect(sameOriginNotificationUrl('https://evil.example/?chat=x', undefined, origin)).toBe(`${origin}/`);
  expect(sameOriginNotificationUrl('https://evil.example/phish', 'chat-1', origin)).toBe(`${origin}/?chat=chat-1`);
  expect(sameOriginNotificationUrl('/?chat=chat-2&extra=1', undefined, origin)).toBe(`${origin}/?chat=chat-2`);
  expect(sameOriginNotificationUrl('not a valid http://[url', undefined, origin)).toBe(`${origin}/`);
});

test('consumeChatIdFromLocation removes chat query while keeping other params and hash', () => {
  const replaced: string[] = [];
  const win = {
    location: { search: '?foo=1&chat=conv-7&bar=2', pathname: '/app', hash: '#bottom' },
    history: { replaceState: (_d: unknown, _u: string, url?: string | URL | null) => { replaced.push(String(url)); } },
  };
  expect(consumeChatIdFromLocation(win)).toBe('conv-7');
  expect(replaced).toEqual(['/app?foo=1&bar=2#bottom']);

  const badWin = {
    location: { search: '?chat=../bad', pathname: '/', hash: '' },
    history: { replaceState: (_d: unknown, _u: string, url?: string | URL | null) => { replaced.push(String(url)); } },
  };
  expect(consumeChatIdFromLocation(badWin)).toBeNull();
  expect(replaced).toEqual(['/app?foo=1&bar=2#bottom', '/']);
});

test('createPendingChatStore persists only valid IDs and clears cleanly', () => {
  const storage = fakeStorage();
  const store = createPendingChatStore('https://mac.example', storage);
  store.set('../bad');
  expect(store.get()).toBeNull();
  store.set('chat-9');
  expect(storage.getItem(pendingChatStorageKey('https://mac.example'))).toBe('chat-9');
  expect(createPendingChatStore('https://mac.example', storage).get()).toBe('chat-9');
  store.clear();
  expect(store.get()).toBeNull();
  expect(storage.getItem(pendingChatStorageKey('https://mac.example'))).toBeNull();
});

test('isOpenChatMessage validates service worker chat navigation messages', () => {
  expect(isOpenChatMessage({ type: 'stasiunai:open-chat', conversationId: 'chat-1' })).toBe(true);
  expect(isOpenChatMessage({ type: 'other', conversationId: 'chat-1' })).toBe(false);
  expect(isOpenChatMessage({ type: 'stasiunai:open-chat', conversationId: '../bad' })).toBe(false);
});

test('notification control never prompts on init and handles default, granted, denied, and unsupported states', async () => {
  await withDOM(async root => {
    let permission: NotificationPermission = 'default';
    let requestCalls = 0;
    const notices: string[] = [];
    const control = createRemoteNotificationControl({
      env: {
        isSecureContext: true,
        hasServiceWorker: true,
        Notification: {
          get permission() { return permission; },
          async requestPermission() {
            requestCalls++;
            permission = 'granted';
            return permission;
          },
        },
      },
      onNotice: message => notices.push(message),
    });
    const dialog = control.dialog as unknown as TestElement & { open: boolean; showModal: () => void; close: () => void };
    dialog.open = false;
    dialog.showModal = () => { dialog.open = true; };
    dialog.close = () => { dialog.open = false; };
    root.append(control.button, control.dialog);

    expect(requestCalls).toBe(0);
    expect(control.button.textContent).toBe('Aktifkan notifikasi');

    control.button.dispatchEvent(new Event('click'));
    await Bun.sleep(0);
    expect(requestCalls).toBe(1);
    expect(control.button.textContent).toBe('Notifikasi aktif');
    expect(notices[0]).toContain('Izin notifikasi aktif');

    control.button.dispatchEvent(new Event('click'));
    expect(dialog.open).toBe(true);
    expect(requireElement(control.dialog, 'h2').textContent).toBe('Izin notifikasi aktif');
    expect(control.dialog.textContent).toContain('Web Push di Mac');
    control.close();
    expect(dialog.open).toBe(false);

    permission = 'denied';
    control.sync();
    expect(control.button.textContent).toBe('Notifikasi diblokir');
    control.button.dispatchEvent(new Event('click'));
    expect(dialog.open).toBe(true);
    expect(requireElement(control.dialog, 'h2').textContent).toBe('Izin notifikasi diblokir');
    expect(control.dialog.textContent).toContain('ikon gembok');
    expect(requestCalls).toBe(1);

    const unsupported = createRemoteNotificationControl({
      env: { isSecureContext: false, hasServiceWorker: false, Notification: undefined },
    });
    const unsupportedDialog = unsupported.dialog as unknown as TestElement & { open: boolean; showModal: () => void; close: () => void };
    unsupportedDialog.open = false;
    unsupportedDialog.showModal = () => { unsupportedDialog.open = true; };
    unsupportedDialog.close = () => { unsupportedDialog.open = false; };
    expect(unsupported.button.textContent).toBe('Notifikasi tidak tersedia');
    unsupported.button.dispatchEvent(new Event('click'));
    expect(unsupportedDialog.open).toBe(true);
    expect(unsupported.dialog.textContent).toContain('HTTPS');
  });
});
