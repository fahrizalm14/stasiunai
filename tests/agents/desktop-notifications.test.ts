import { expect, test } from 'bun:test';
import { createPlatform } from '../../src/platform/desktop.js';
import { createTaskFeatures } from '../../src/ui/task-wiring.js';
import { createConversation, createStore } from '../../src/ui/state.js';
import { withDOM } from '../ui/dom-fixture.js';

test('desktop notification permission is requested only from the explicit action', async () => {
  let state = 'prompt';
  const requests = [];
  const shown = [];
  const platform = await createPlatform({
    fs: {},
    permissions: {
      state: async () => state,
      request: async names => { requests.push(names); state = 'granted'; },
    },
    notification: { show: async value => shown.push(value) },
  });
  expect(await platform.app.notify('Selesai')).toBe(false);
  expect(requests).toEqual([]);
  expect(await platform.app.requestNotificationAccess()).toBe('granted');
  expect(requests).toEqual([['notifications']]);
  expect(await platform.app.notify('Selesai')).toBe(true);
  expect(shown).toEqual([{ body: 'Selesai' }]);
  await platform.app.requestNotificationAccess();
  expect(requests).toHaveLength(1);
});

test('desktop notification failures report that a fallback is needed', async () => {
  const platform = await createPlatform({
    fs: {}, permissions: { state: async () => 'denied', request: async () => { throw Error('unexpected'); } },
  });
  expect(await platform.app.notify('Selesai')).toBe(false);
  expect(await platform.app.requestNotificationAccess()).toBe('denied');
});

/** Set the document visibility and focus state used by the notification policy. */
function setWindowState(document, { visibility = 'visible', focus } = {}) {
  document.visibilityState = visibility;
  if (focus === undefined) delete document.hasFocus;
  else document.hasFocus = () => focus;
}

function notificationFeatures(platformApp = { notify: async () => true }, persistence = {
  getRepo: () => ({}), getChats: () => ({}),
}) {
  const store = createStore();
  const notices = [];
  const features = createTaskFeatures({
    store, getTurns: () => ({}), persistence, quota: {},
    getPlatform: () => ({ app: platformApp }),
  });
  features.setToast((text, options) => notices.push({ text, options }));
  return { store, features, notices };
}

function addChat(store, title) {
  const conv = createConversation({ activeAgent: 'claude' });
  conv.title = title;
  store.state.conversations.push(conv);
  return conv;
}

test('a focused visible chat updates in place without notification or subtask notices', () => withDOM(async () => {
  setWindowState(document, { visibility: 'visible', focus: true });
  const shown = [];
  const { store, features, notices } = notificationFeatures({ notify: async text => { shown.push(text); return true; } });
  const conv = store.getActiveConversation();
  conv.title = 'Chat aktif';
  features.notifyBackgroundSettled(conv, { title: 'Tes', state: 'done' });
  features.queue.onSettled(conv, { agent: 'claude', status: 'done' }, {});
  features.notifyBackgroundSettled(conv, { title: 'Linter', state: 'error', backgroundInterrupted: true });
  await Bun.sleep(0);
  expect(shown).toEqual([]);
  expect(notices).toEqual([]);
}));

test('main turn notifications fire once when visible but unfocused, hidden, or in another chat', () => withDOM(async () => {
  const shown = [];
  const { store, features, notices } = notificationFeatures({ notify: async text => { shown.push(text); return true; } });
  const a = store.getActiveConversation();
  a.title = 'Chat A';
  features.queue.onSettled(a, { agent: 'claude', status: 'done' }, {});
  await Bun.sleep(0);
  expect(shown).toEqual([]);

  setWindowState(document, { visibility: 'visible', focus: false });
  features.queue.onSettled(a, { agent: 'claude', status: 'done' }, {});
  await Bun.sleep(0);
  expect(shown).toEqual(['Claude Code selesai: Chat A']);

  setWindowState(document, { visibility: 'hidden', focus: true });
  features.queue.onSettled(a, { agent: 'claude', status: 'done' }, {});
  await Bun.sleep(0);
  expect(shown).toHaveLength(2);

  setWindowState(document, { visibility: 'visible', focus: true });
  const b = addChat(store, 'Chat B');
  store.selectConversation(b.id);
  features.queue.onSettled(a, { agent: 'claude', status: 'done' }, {});
  await Bun.sleep(0);
  expect(shown).toHaveLength(3);
  expect(shown.every(text => text === 'Claude Code selesai: Chat A')).toBe(true);
  expect(notices).toEqual([]);
}));

test('visibility is the fallback when the host has no focus check', () => withDOM(async () => {
  const shown = [];
  const { store, features } = notificationFeatures({ notify: async text => { shown.push(text); return true; } });
  const conv = store.getActiveConversation();
  conv.title = 'Tanpa fokus API';
  setWindowState(document, { visibility: 'visible' });
  features.queue.onSettled(conv, { agent: 'claude', status: 'done' }, {});
  await Bun.sleep(0);
  expect(shown).toEqual([]);

  setWindowState(document, { visibility: 'hidden' });
  features.queue.onSettled(conv, { agent: 'claude', status: 'done' }, {});
  await Bun.sleep(0);
  expect(shown).toEqual(['Claude Code selesai: Tanpa fokus API']);
}));

test('Turn Dock decisions request an audible toast in focused and background chats', () => withDOM(async () => {
  const shown = [];
  const { store, features, notices } = notificationFeatures({ notify: async text => { shown.push(text); return true; } });
  const conv = store.getActiveConversation();
  conv.title = 'Tugas';
  setWindowState(document, { focus: true });
  const assistant = { role: 'assistant', agent: 'claude', status: 'done', question: { status: 'pending' } };
  conv.messages.push(assistant);
  features.queue.onSettled(conv, assistant, {});
  features.notifyApproval(conv, { tool: 'Edit' });
  expect(shown).toEqual([]);
  expect(notices).toEqual([
    { text: 'Claude Code butuh jawaban: Tugas', options: { turnRequest: true } },
    { text: 'Claude Code butuh izin (Edit): Tugas', options: { turnRequest: true } },
  ]);

  setWindowState(document, { focus: false });
  assistant.question.status = 'answered';
  assistant.blocked = { state: 'blocked', actions: ['change-permission'] };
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
  features.queue.onSettled(conv, { agent: 'claude', status: 'done', question: { status: 'pending' } }, {});
  features.queue.onSettled(conv, { agent: 'codex', status: 'done', blocked: { state: 'blocked' } }, {});
  features.queue.onSettled(conv, { agent: 'agy', status: 'error' }, {});
  await Bun.sleep(0);
  expect(notices).toHaveLength(3);
  expect(notices[0].text).toContain('Claude Code butuh jawaban: Tugas');
  expect(notices[0].options.actionLabel).toBe('Izinkan');
  expect(notices[1].text).toContain('Codex terblokir oleh izin: Tugas');
  expect(notices[1].options).toBeUndefined();
  expect(notices[2].text).toContain('Antigravity gagal: Tugas');
  expect(requested).toBe(0);
  notices[0].options.onAction();
  expect(requested).toBe(1);
}));
