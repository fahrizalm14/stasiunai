import { expect, test } from 'bun:test';
import { createPlatform } from '../../src/platform/desktop.js';
import { createTaskFeatures } from '../../src/ui/task-wiring.js';
import { createStore } from '../../src/ui/state.js';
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

test('task completions fall back to a toast and offer the desktop permission once', () => withDOM(async () => {
  const store = createStore();
  const conv = store.getActiveConversation();
  let requested = 0;
  const notices = [];
  const features = createTaskFeatures({
    store, getTurns: () => ({}), persistence: {}, quota: {},
    getPlatform: () => ({ app: {
      notify: async () => false,
      notificationAccessState: async () => 'prompt',
      requestNotificationAccess: async () => { requested += 1; },
    } }),
  });
  features.setToast((text, options) => notices.push({ text, options }));
  features.notifyBackgroundSettled(conv, { title: 'Tes', state: 'done' });
  features.notifyBackgroundSettled(conv, { title: 'Linter', state: 'error', backgroundInterrupted: true });
  await Bun.sleep(0);
  expect(notices).toHaveLength(2);
  expect(notices[0].text).toContain('Subtask selesai: Tes');
  expect(notices[0].options.actionLabel).toBe('Izinkan');
  expect(notices[1].text).toContain('Subtask tidak dapat dipantau lagi: Linter');
  expect(notices[1].options).toBeUndefined();
  expect(requested).toBe(0);
  notices[0].options.onAction();
  expect(requested).toBe(1);
}));
