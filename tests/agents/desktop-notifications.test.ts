import { expect, test } from 'bun:test';
import type { DesktopApp } from '../../src/platform/desktop.js';
import { createPlatform } from '../../src/platform/desktop.js';
import { openNotificationChat } from '../../src/ui/notification-click.js';
import { createTauriPlatform, listenForNotificationClicks } from '../../src/platform/tauri.js';
import { createTaskFeatures, type TaskFeaturesDeps, type ToastOptions } from '../../src/ui/task-wiring.js';
import { sidebarConversationStatus } from '../../src/ui/task-panel.js';
import { activeTurnPrompt } from '../../src/ui/turn-dock.js';
import { createConversation, createStore, type ChatMessage, type Store } from '../../src/ui/state.js';
import { mockPlatform, must } from '../platform/mock.js';
import { withDOM } from '../ui/dom-fixture.js';

interface NotifyAppOverrides {
  notify?: (text: string) => Promise<boolean | void>;
  notifyChat?: (text: string, conversationId: string) => Promise<boolean>;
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

test('Tauri host reports boolean delivery result from app_notify', () => withDOM(async () => {
  const calls: Array<{ command: string; args?: Record<string, unknown> }> = [];
  (window as Window & { __TAURI__?: unknown }).__TAURI__ = {
    core: {
      async invoke(command: string, args?: Record<string, unknown>) {
        calls.push({ command, args });
        return true;
      },
      Channel: class {},
    },
  };
  const platform = createTauriPlatform();
  const result: unknown = await platform.app.notify('Selesai');
  expect(result).toBe(true);
  expect(calls).toEqual([{ command: 'app_notify', args: { text: 'Selesai' } }]);
  setWindowState(document, { focus: false });
  const { store, features, notices } = notificationFeatures(platform.app);
  const chat = store.getActiveConversation();
  features.notifyApproval(chat, { tool: 'Edit' });
  await Bun.sleep(0);
  expect(calls[1]).toEqual({ command: 'app_notify', args: { text: expect.any(String), conversationId: chat.id } });
  expect(notices).toEqual([]);

  const other = addChat(store, 'Lain');
  const warnings: string[] = [];
  await listenForNotificationClicks(id => openNotificationChat(store.state, id, store.selectConversation, msg => warnings.push(msg)));
  expect(calls[2]?.command).toBe('notification_listen');
  const channel = calls[2]?.args?.onClick as { onmessage(id: unknown): void };
  chat.unreadDone = true;
  channel.onmessage(chat.id);
  expect(chat.unreadDone).toBe(false);
  channel.onmessage(other.id);
  expect(store.getActiveConversation()).toBe(other);
  channel.onmessage('../../deleted');
  expect(store.getActiveConversation()).toBe(other);
  expect(warnings).toEqual(['Chat sudah tidak tersedia.']);
}));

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
  const opened: string[] = [];
  const base = mockPlatform();
  const features = createTaskFeatures({
    store,
    getTurns: () => ({}) as ReturnType<TaskFeaturesDeps['getTurns']>,
    persistence: persistence as TaskFeaturesDeps['persistence'],
    quota: {} as TaskFeaturesDeps['quota'],
    onSelectConversation: id => {
      opened.push(id);
      store.selectConversation(id);
    },
    getPlatform: () => ({
      ...base,
      app: { ...base.app, ...platformApp } as unknown as typeof base.app,
    }),
  });
  features.setToast((text, options) => { notices.push({ text, options }); });
  return { store, features, notices, opened };
}

function addChat(store: Store, title: string) {
  const conv = createConversation({ activeAgent: 'claude' });
  conv.title = title;
  store.state.conversations.push(conv);
  return conv;
}

test('viewing the active chat shows no toast, OS notice, or sidebar done mark for any outcome', () => withDOM(async () => {
  setWindowState(document, { visibility: 'visible', focus: true });
  const shown: string[] = [];
  const { store, features, notices } = notificationFeatures({ notify: async text => { shown.push(text); return true; } });
  const conv = store.getActiveConversation();
  conv.title = 'Chat aktif';

  const questionMsg: ChatMessage = {
    id: 'm-q', role: 'assistant', createdAt: 0, agent: 'claude', status: 'done',
    question: { status: 'pending', prompt: 'Lanjut?', options: [], items: [] },
  };
  conv.messages.push(questionMsg);
  features.notifyApproval(conv, { tool: 'Edit' });
  features.queue.onSettled(conv, questionMsg, {});
  features.queue.onSettled(conv, { id: 'm-err', role: 'assistant', createdAt: 0, agent: 'claude', status: 'error' }, {});
  features.notifyBackgroundSettled(conv, { title: 'Tes', state: 'done' });
  features.queue.onSettled(conv, { id: 'm-done', role: 'assistant', createdAt: 0, agent: 'claude', status: 'done' }, {});
  features.queue.onSettled(conv, { id: 'm-stop', role: 'assistant', createdAt: 0, agent: 'claude', status: 'stopped' }, {});
  features.notifyBackgroundSettled(conv, { title: 'Linter', state: 'error', backgroundInterrupted: true });
  await Bun.sleep(0);

  expect(shown).toEqual([]);
  expect(notices).toEqual([]);
  expect(conv.unreadDone).toBeFalsy();
}));

test('active app with another chat routes events in-app only and never sends OS notifications', () => withDOM(async () => {
  setWindowState(document, { visibility: 'visible', focus: true });
  const shown: string[] = [];
  const { store, features, notices, opened } = notificationFeatures({ notify: async text => { shown.push(text); return true; } });
  const a = store.getActiveConversation();
  a.title = 'Chat A';
  const b = addChat(store, 'Chat B');
  store.selectConversation(b.id);

  features.notifyApproval(a, { tool: 'Edit' });
  const questionMsg: ChatMessage = {
    id: 'm-q', role: 'assistant', createdAt: 0, agent: 'claude', status: 'done',
    question: { status: 'pending', prompt: 'Pilih?', options: [], items: [] },
  };
  a.messages.push(questionMsg);
  features.queue.onSettled(a, questionMsg, {});
  features.queue.onSettled(a, { id: 'm-err', role: 'assistant', createdAt: 0, agent: 'agy', status: 'error' }, {});
  features.queue.onSettled(a, {
    id: 'm-blk', role: 'assistant', createdAt: 0, agent: 'codex', status: 'done',
    blocked: { state: 'blocked', source: 'preset', agent: 'codex', permission: 'read-only', tool: 'Edit', path: null, write: true, message: '', actions: [] },
  }, {});
  features.queue.onSettled(a, { id: 'm-done', role: 'assistant', createdAt: 0, agent: 'claude', status: 'done' }, {});
  features.queue.onSettled(a, { id: 'm-stop', role: 'assistant', createdAt: 0, agent: 'claude', status: 'stopped' }, {});
  await Bun.sleep(0);

  expect(shown).toEqual([]);
  expect(a.unreadDone).toBe(true);
  expect(notices).toHaveLength(4);
  expect(notices[0]?.text).toBe('Claude Code butuh izin (Edit): Chat A');
  expect(notices[0]?.options?.turnRequest).toBe(true);
  expect(notices[0]?.options?.actionLabel).toBe('Buka chat');
  expect(notices[1]?.text).toBe('Claude Code butuh jawaban: Chat A');
  expect(notices[1]?.options?.turnRequest).toBe(true);
  expect(notices[1]?.options?.actionLabel).toBe('Buka chat');
  expect(notices[2]?.text).toBe('Antigravity gagal: Chat A');
  expect(notices[2]?.options?.tone).toBe('error');
  expect(notices[2]?.options?.actionLabel).toBe('Buka chat');
  expect(notices[3]?.text).toBe('Codex terblokir oleh izin: Chat A');
  expect(notices[3]?.options?.tone).toBe('warning');
  expect(notices[3]?.options?.actionLabel).toBe('Buka chat');

  // Clicking "Buka chat" selects Chat A and clears its unread-done mark.
  must(notices[0]?.options?.onAction, 'open chat action')();
  expect(opened).toEqual([a.id]);
  expect(store.state.activeConversationId).toBe(a.id);
  expect(a.unreadDone).toBe(false);
  // Pending question stays visible when returning to Chat A.
  expect(activeTurnPrompt(a)).toMatchObject({ kind: 'question', message: questionMsg });
}));

test('stopped turns produce no notice, toast, or sidebar indicator in any window state', () => withDOM(async () => {
  const shown: string[] = [];
  const { store, features, notices } = notificationFeatures({ notify: async text => { shown.push(text); return true; } });
  const a = store.getActiveConversation();
  a.title = 'Chat A';
  const b = addChat(store, 'Chat B');

  setWindowState(document, { visibility: 'visible', focus: true });
  features.queue.onSettled(a, { id: 'm1', role: 'assistant', createdAt: 0, agent: 'claude', status: 'stopped' }, {});
  store.selectConversation(b.id);
  features.queue.onSettled(a, { id: 'm2', role: 'assistant', createdAt: 0, agent: 'claude', status: 'stopped' }, {});
  setWindowState(document, { visibility: 'visible', focus: false });
  features.queue.onSettled(a, { id: 'm3', role: 'assistant', createdAt: 0, agent: 'claude', status: 'stopped' }, {});
  setWindowState(document, { visibility: 'hidden', focus: true });
  features.queue.onSettled(a, { id: 'm4', role: 'assistant', createdAt: 0, agent: 'claude', status: 'stopped' }, {});
  await Bun.sleep(0);

  expect(shown).toEqual([]);
  expect(notices).toEqual([]);
  expect(a.unreadDone).toBeFalsy();
}));

test('inactive or hidden app sends OS notifications only without double toasts and marks done unseen', () => withDOM(async () => {
  const shown: string[] = [];
  const { store, features, notices } = notificationFeatures({ notify: async text => { shown.push(text); return true; } });
  const conv = store.getActiveConversation();
  conv.title = 'Tugas';

  setWindowState(document, { visibility: 'visible', focus: false });
  features.notifyApproval(conv, { tool: 'Edit' });
  const assistant: ChatMessage = {
    id: 'm1', role: 'assistant', createdAt: 0, agent: 'claude', status: 'done',
    question: { status: 'pending', prompt: '', options: [], items: [] },
  };
  conv.messages.push(assistant);
  features.queue.onSettled(conv, assistant, {});
  must(assistant.question, 'assistant question').status = 'answered';
  assistant.blocked = {
    state: 'blocked', source: 'preset', agent: 'claude', permission: 'read-only',
    tool: 'Edit', path: null, write: true, message: '', actions: ['change-permission'],
  };
  features.queue.onSettled(conv, assistant, {});
  features.queue.onSettled(conv, { id: 'm2', role: 'assistant', createdAt: 0, agent: 'agy', status: 'error' }, {});
  features.queue.onSettled(conv, { id: 'm3', role: 'assistant', createdAt: 0, agent: 'claude', status: 'done' }, {});
  await Bun.sleep(0);

  expect(shown).toEqual([
    'Claude Code butuh izin (Edit): Tugas',
    'Claude Code butuh jawaban: Tugas',
    'Claude Code butuh izin: Tugas',
    'Antigravity gagal: Tugas',
    'Claude Code selesai: Tugas',
  ]);
  expect(notices).toEqual([]);
  expect(conv.unreadDone).toBe(true);

  setWindowState(document, { visibility: 'hidden', focus: true });
  conv.unreadDone = false;
  features.queue.onSettled(conv, { id: 'm4', role: 'assistant', createdAt: 0, agent: 'claude', status: 'done' }, {});
  await Bun.sleep(0);
  expect(shown).toHaveLength(6);
  expect(notices).toEqual([]);
  expect(conv.unreadDone).toBe(true);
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

test('failed OS notifications fall back to a toast with Buka chat or a one-time permission offer', () => withDOM(async () => {
  setWindowState(document, { visibility: 'visible', focus: false });
  let requested = 0;
  const { store, features, notices, opened } = notificationFeatures({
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
  expect(notices[1]?.options?.tone).toBe('warning');
  expect(notices[1]?.options?.actionLabel).toBe('Buka chat');
  expect(notices[2]?.text).toContain('Antigravity gagal: Tugas');
  expect(notices[2]?.options?.tone).toBe('error');
  expect(notices[2]?.options?.actionLabel).toBe('Buka chat');
  expect(requested).toBe(0);
  must(notices[0]?.options?.onAction, 'permission offer action')();
  expect(requested).toBe(1);
  must(notices[2]?.options?.onAction, 'open chat fallback action')();
  expect(opened).toEqual([conv.id]);
}));

test('throwing or void OS notification calls trigger the fallback toast', () => withDOM(async () => {
  setWindowState(document, { visibility: 'visible', focus: false });
  const throwing = notificationFeatures({ notify: async () => { throw new Error('osascript failed'); } });
  const convA = throwing.store.getActiveConversation();
  convA.title = 'Error notif';
  throwing.features.queue.onSettled(convA, { id: 'm1', role: 'assistant', createdAt: 0, agent: 'claude', status: 'done' }, {});
  await Bun.sleep(0);
  expect(throwing.notices).toHaveLength(1);
  expect(throwing.notices[0]?.text).toBe('Claude Code selesai: Error notif');
  expect(throwing.notices[0]?.options?.actionLabel).toBe('Buka chat');

  const voidHost = notificationFeatures({ notify: async () => undefined });
  const convB = voidHost.store.getActiveConversation();
  convB.title = 'Void notif';
  voidHost.features.queue.onSettled(convB, { id: 'm2', role: 'assistant', createdAt: 0, agent: 'claude', status: 'done' }, {});
  await Bun.sleep(0);
  expect(voidHost.notices).toHaveLength(1);
  expect(voidHost.notices[0]?.text).toBe('Claude Code selesai: Void notif');
}));

test('sidebar shows unseen done status, prioritizes active states, and clears when opened or refocused', () => withDOM(async () => {
  const { store, features } = notificationFeatures();
  const conv = store.getActiveConversation();
  conv.title = 'Selesai';
  expect(sidebarConversationStatus(conv, features.queue)).toBeNull();

  setWindowState(document, { visibility: 'visible', focus: false });
  features.queue.onSettled(conv, { id: 'm1', role: 'assistant', createdAt: 0, agent: 'claude', status: 'done' }, {});
  await Bun.sleep(0);
  expect(sidebarConversationStatus(conv, features.queue)).toEqual({ label: 'Selesai', tone: 'done', queued: 0 });

  // Active running or approval states outrank the done marker.
  conv.running = true;
  expect(sidebarConversationStatus(conv, features.queue)?.tone).toBe('running');
  conv.running = false;
  expect(sidebarConversationStatus(conv, features.queue)?.tone).toBe('done');

  // Reopening the active chat clears the marker.
  store.selectConversation(conv.id);
  expect(conv.unreadDone).toBe(false);
  expect(sidebarConversationStatus(conv, features.queue)).toBeNull();

  // Refocusing clears the marker on the active chat, but never while still unfocused.
  features.queue.onSettled(conv, { id: 'm2', role: 'assistant', createdAt: 0, agent: 'claude', status: 'done' }, {});
  await Bun.sleep(0);
  features.clearActiveUnread();
  expect(conv.unreadDone).toBe(true);
  setWindowState(document, { visibility: 'visible', focus: true });
  features.clearActiveUnread();
  expect(conv.unreadDone).toBe(false);
}));

test('pending question card stays visible after returning from another chat even when notification failed', () => withDOM(async () => {
  setWindowState(document, { visibility: 'visible', focus: false });
  const { store, features, notices } = notificationFeatures({ notify: async () => false });
  const a = store.getActiveConversation();
  a.title = 'Chat A';
  const b = addChat(store, 'Chat B');
  const q: ChatMessage = {
    id: 'm-q', role: 'assistant', createdAt: 0, agent: 'claude', status: 'done',
    question: { status: 'pending', prompt: 'Konfirmasi?', options: ['Ya', 'Tidak'], items: [] },
  };
  a.messages.push(q);
  features.queue.onSettled(a, q, {});
  await Bun.sleep(0);
  expect(notices).toHaveLength(1);
  store.selectConversation(b.id);
  expect(activeTurnPrompt(store.getActiveConversation())).toBeNull();
  store.selectConversation(a.id);
  expect(activeTurnPrompt(store.getActiveConversation())).toMatchObject({ kind: 'question', message: q });
}));

test('denied native delivery falls back once without retrying generic notify', () => withDOM(async () => {
  setWindowState(document, { focus: false });
  let retries = 0;
  const { store, features, notices } = notificationFeatures({
    notifyChat: async () => false,
    notify: async () => { retries++; return true; },
  });
  features.notifyApproval(store.getActiveConversation(), { tool: 'Edit' });
  await Bun.sleep(0);
  expect(retries).toBe(0);
  expect(notices).toHaveLength(1);
  expect(notices[0]?.options?.actionLabel).toBe('Buka chat');
}));
