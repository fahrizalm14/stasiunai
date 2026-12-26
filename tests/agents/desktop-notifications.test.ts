import { expect, test } from 'bun:test';
import type { DesktopApp } from '../../src/platform/desktop.js';
import { createPlatform } from '../../src/platform/desktop.js';
import { createTaskFeatures, type TaskFeaturesDeps, type ToastOptions } from '../../src/ui/task-wiring.js';
import { createConversation, createStore, type ChatMessage, type Store } from '../../src/ui/state.js';
import { mockPlatform, must } from '../platform/mock.js';
import { withDOM } from '../ui/dom-fixture.js';

interface NotifyAppOverrides {
  notify?: (text: string) => Promise<boolean>;
  notificationAccessState?: () => Promise<string>;
  requestNotificationAccess?: () => Promise<unknown>;
}

test('desktop notification permission is requested only from the explicit action', async () => {
  let state = 'prompt';
  const requests: string[][] = [];
  const shown: Array<{ body: string }> = [];
  const platform = await createPlatform({
    fs: {},
    permissions: {
      state: async () => state,
      request: async (names: string[]) => { requests.push(names); state = 'granted'; },
    },
    notification: { show: async (value: { body: string }) => { shown.push(value); } },
  });
  const app = platform.app as unknown as DesktopApp;
  expect(await app.notify('Selesai')).toBe(false);
  expect(requests).toEqual([]);
  expect(await app.requestNotificationAccess()).toBe('granted');
  expect(requests).toEqual([['notifications']]);
  expect(await app.notify('Selesai')).toBe(true);
  expect(shown).toEqual([{ body: 'Selesai' }]);
  await app.requestNotificationAccess();
  expect(requests).toHaveLength(1);
});

test('desktop notification failures report that a fallback is needed', async () => {
  const platform = await createPlatform({
    fs: {}, permissions: { state: async () => 'denied', request: async () => { throw Error('unexpected'); } },
  });
  const app = platform.app as unknown as DesktopApp;
  expect(await app.notify('Selesai')).toBe(false);
  expect(await app.requestNotificationAccess()).toBe('denied');
});

/** Set the document visibility and focus state used by the notification policy. */
function setWindowState(doc: Document, { visibility = 'visible', focus }: { visibility?: DocumentVisibilityState; focus?: boolean } = {}) {
  Object.defineProperty(doc, 'visibilityState', { value: visibility, configurable: true });
  const target = doc as Omit<Document, 'hasFocus'> & { hasFocus?: () => boolean };
  if (focus === undefined) delete target.hasFocus;
  else target.hasFocus = () => focus;
}

function notificationFeatures(
  platformApp: NotifyAppOverrides = { notify: async () => true },
  persistence: Partial<TaskFeaturesDeps['persistence']> = {
    getRepo: () => ({}) as ReturnType<TaskFeaturesDeps['persistence']['getRepo']>,
  },
) {
  const store = createStore();
  const notices: Array<{ text: string; options?: ToastOptions }> = [];
  const base = mockPlatform();
  const features = createTaskFeatures({
    store,
    getTurns: () => ({}) as ReturnType<TaskFeaturesDeps['getTurns']>,
    persistence: persistence as TaskFeaturesDeps['persistence'],
    quota: {} as TaskFeaturesDeps['quota'],
    getPlatform: () => ({
      ...base,
      app: { ...base.app, ...platformApp } as unknown as typeof base.app,
    }),
  });
  features.setToast((text, options) => { notices.push({ text, options }); });
  return { store, features, notices };
}

function addChat(store: Store, title: string) {
  const conv = createConversation({ activeAgent: 'claude' });
  conv.title = title;
  store.state.conversations.push(conv);
  return conv;
}

test('a focused visible chat updates in place without notification or subtask notices', () => withDOM(async () => {
  setWindowState(document, { visibility: 'visible', focus: true });
  const shown: string[] = [];
  const { store, features, notices } = notificationFeatures({ notify: async text => { shown.push(text); return true; } });
  const conv = store.getActiveConversation();
  conv.title = 'Chat aktif';
  features.notifyBackgroundSettled(conv, { title: 'Tes', state: 'done' });
  features.queue.onSettled(conv, { id: 'm1', role: 'assistant', createdAt: 0, agent: 'claude', status: 'done' }, {});
  features.notifyBackgroundSettled(conv, { title: 'Linter', state: 'error', backgroundInterrupted: true });
  await Bun.sleep(0);
  expect(shown).toEqual([]);
  expect(notices).toEqual([]);
}));

test('main turn notifications fire once when visible but unfocused, hidden, or in another chat', () => withDOM(async () => {
  const shown: string[] = [];
  const { store, features, notices } = notificationFeatures({ notify: async text => { shown.push(text); return true; } });
  const a = store.getActiveConversation();
  a.title = 'Chat A';
  features.queue.onSettled(a, { id: 'm1', role: 'assistant', createdAt: 0, agent: 'claude', status: 'done' }, {});
  await Bun.sleep(0);
  expect(shown).toEqual([]);

  setWindowState(document, { visibility: 'visible', focus: false });
  features.queue.onSettled(a, { id: 'm1', role: 'assistant', createdAt: 0, agent: 'claude', status: 'done' }, {});
  await Bun.sleep(0);
  expect(shown).toEqual(['Claude Code selesai: Chat A']);

  setWindowState(document, { visibility: 'hidden', focus: true });
  features.queue.onSettled(a, { id: 'm1', role: 'assistant', createdAt: 0, agent: 'claude', status: 'done' }, {});
  await Bun.sleep(0);
  expect(shown).toHaveLength(2);

  setWindowState(document, { visibility: 'visible', focus: true });
  const b = addChat(store, 'Chat B');
  store.selectConversation(b.id);
  features.queue.onSettled(a, { id: 'm1', role: 'assistant', createdAt: 0, agent: 'claude', status: 'done' }, {});
  await Bun.sleep(0);
  expect(shown).toHaveLength(3);
  expect(shown.every(text => text === 'Claude Code selesai: Chat A')).toBe(true);
  expect(notices).toEqual([]);
}));

test('visibility is the fallback when the host has no focus check', () => withDOM(async () => {
  const shown: string[] = [];
  const { store, features } = notificationFeatures({ notify: async text => { shown.push(text); return true; } });
  const conv = store.getActiveConversation();
  conv.title = 'Tanpa fokus API';
  setWindowState(document, { visibility: 'visible' });
  features.queue.onSettled(conv, { id: 'm1', role: 'assistant', createdAt: 0, agent: 'claude', status: 'done' }, {});
  await Bun.sleep(0);
  expect(shown).toEqual([]);

  setWindowState(document, { visibility: 'hidden' });
  features.queue.onSettled(conv, { id: 'm1', role: 'assistant', createdAt: 0, agent: 'claude', status: 'done' }, {});
  await Bun.sleep(0);
  expect(shown).toEqual(['Claude Code selesai: Tanpa fokus API']);
}));

test('Turn Dock decisions request an audible toast in focused and background chats', () => withDOM(async () => {
  const shown: string[] = [];
  const { store, features, notices } = notificationFeatures({ notify: async text => { shown.push(text); return true; } });
  const conv = store.getActiveConversation();
  conv.title = 'Tugas';
  setWindowState(document, { focus: true });
  const assistant: ChatMessage = {
    id: 'm1', role: 'assistant', createdAt: 0, agent: 'claude', status: 'done',
    question: { status: 'pending', prompt: '', options: [], items: [] },
  };
  conv.messages.push(assistant);
  features.queue.onSettled(conv, assistant, {});
  features.notifyApproval(conv, { tool: 'Edit' });
  expect(shown).toEqual([]);
  expect(notices).toEqual([
    { text: 'Claude Code butuh jawaban: Tugas', options: { turnRequest: true } },
    { text: 'Claude Code butuh izin (Edit): Tugas', options: { turnRequest: true } },
  ]);

  setWindowState(document, { focus: false });
  must(assistant.question, 'assistant question').status = 'answered';
  assistant.blocked = {
    state: 'blocked', source: 'preset', agent: 'claude', permission: 'read-only',
    tool: 'Edit', path: null, write: true, message: '', actions: ['change-permission'],
  };
  features.queue.onSettled(conv, assistant, {});
  await Bun.sleep(0);
  expect(shown).toEqual(['Claude Code butuh izin: Tugas']);
  expect(notices.at(-1)).toEqual({ text: shown[0], options: { turnRequest: true } });
}));

test('unfocused results report outcomes and fall back to a toast with a one-time permission offer', () => withDOM(async () => {
  setWindowState(document, { visibility: 'visible', focus: false });
  let requested = 0;
  const { store, features, notices } = notificationFeatures({
    notify: async () => false,
    notificationAccessState: async () => 'prompt',
    requestNotificationAccess: async () => { requested += 1; },
  });
  const conv = store.getActiveConversation();
  conv.title = 'Tugas';
  features.queue.onSettled(conv, { id: 'm1', role: 'assistant', createdAt: 0, agent: 'claude', status: 'done', question: { status: 'pending', prompt: '', options: [], items: [] } }, {});
  features.queue.onSettled(conv, {
    id: 'm2', role: 'assistant', createdAt: 0, agent: 'codex', status: 'done',
    blocked: { state: 'blocked', source: 'preset', agent: 'codex', permission: 'read-only', tool: 'Edit', path: null, write: true, message: '', actions: [] },
  }, {});
  features.queue.onSettled(conv, { id: 'm3', role: 'assistant', createdAt: 0, agent: 'agy', status: 'error' }, {});
  await Bun.sleep(0);
  expect(notices).toHaveLength(3);
  expect(notices[0]?.text).toContain('Claude Code butuh jawaban: Tugas');
  expect(notices[0]?.options?.actionLabel).toBe('Izinkan');
  expect(notices[1]?.text).toContain('Codex terblokir oleh izin: Tugas');
  expect(notices[1]?.options).toBeUndefined();
  expect(notices[2]?.text).toContain('Antigravity gagal: Tugas');
  expect(requested).toBe(0);
  must(notices[0]?.options?.onAction, 'permission offer action')();
  expect(requested).toBe(1);
}));
