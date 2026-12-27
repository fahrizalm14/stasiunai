import { expect, test } from 'bun:test';
import { requireAll, requireElement, type TestElement, withDOM } from './dom-fixture.js';
import type { BrowserApi, BrowserEvent, BrowserPageState } from '../../src/platform/contract.js';
import { createBrowserTab } from '../../src/ui/panel-browser.js';

function setup(root: TestElement) {
  const view = document.createElement('div');
  root.append(view);
  const tab = createBrowserTab(view, { getOwnHref: () => 'http://127.0.0.1:4100/' });
  const [back, forward, reload] = requireAll(view, 'button');
  return { view, tab, back, forward, reload, src: () => view.querySelector<HTMLIFrameElement>('.browser-frame')?.src };
}
const click = (button: EventTarget) => button.dispatchEvent(new Event('click'));

test('back, forward and a new address follow normal browser history', () => withDOM(root => {
  const { tab, back, forward, src } = setup(root);
  expect([back.disabled, forward.disabled]).toEqual([true, true]);
  tab.open('3000');
  tab.open('example.com');
  click(back);
  expect(src()).toBe('http://localhost:3000/');
  click(forward);
  expect(src()).toBe('https://example.com/');
  click(back);
  tab.open('3001');
  expect([back.disabled, forward.disabled]).toEqual([false, true]);
}));

test('pages keep their origin but cannot navigate the app, and reload uses a new frame', () => withDOM(root => {
  const { view, tab, reload, src } = setup(root);
  tab.open('3000');
  const frame = requireElement<HTMLIFrameElement>(view, '.browser-frame');
  const sandbox = frame.getAttribute('sandbox')?.split(' ') ?? [];
  expect(sandbox).toContain('allow-same-origin');
  expect(sandbox.some(value => value.startsWith('allow-top-navigation'))).toBe(false);
  expect(frame.referrerPolicy).toBe('no-referrer');
  click(reload);
  expect(view.querySelector('.browser-frame')).not.toBe(frame);
  expect(src()).toBe('http://localhost:3000/');
}));

test('a refused address reports an error and keeps the current page', () => withDOM(root => {
  const { view, tab, src } = setup(root);
  tab.open('3000');
  expect(tab.open('4100')).toBe(false);
  expect(requireElement(view, '.is-error').textContent).toContain('StasiunAI');
  expect(src()).toBe('http://localhost:3000/');
}));

test('the embedding hint and external link follow the current page', () => withDOM(root => {
  const { view, tab } = setup(root);
  const note = requireElement(view, '.browser-note');
  expect(note.hidden).toBe(true);
  tab.open('example.com');
  expect(note.hidden).toBe(false);
  expect(requireElement<HTMLAnchorElement>(view, 'a').href).toBe('https://example.com/');
  tab.open('3000');
  expect(note.hidden).toBe(true);
}));

test('full screen keeps the loaded page, and Esc or hiding the tab returns to the panel', () => withDOM(root => {
  const { view, tab } = setup(root);
  tab.open('3000');
  const frame = view.querySelector('.browser-frame');
  const pane = requireElement<HTMLDialogElement>(view, '.browser-pane');
  const expand = requireElement(view, '.browser-expand');
  click(expand);
  expect(expand.getAttribute('aria-label')).toBe('Kembali ke panel');
  expect(pane.getAttribute('role')).not.toBe('region');
  pane.dispatchEvent(new Event('cancel', { cancelable: true }));
  expect(expand.getAttribute('aria-label')).toBe('Layar penuh');
  click(expand);
  tab.onHide();
  expect(expand.getAttribute('aria-label')).toBe('Layar penuh');
  expect(pane.open).toBe(true);
  expect(view.querySelector('.browser-frame')).toBe(frame);
}));

function createMockBrowser() {
  const calls: string[] = [];
  const external: string[] = [];
  let listener: ((event: BrowserEvent) => void) | null = null;
  let findResult = true;
  const api: BrowserApi = {
    async listen(onEvent) { listener = onEvent; },
    async navigate(id, url) { calls.push(`navigate:${id}:${url}`); },
    async place(id, area) { calls.push(`place:${id}:${area ? 'show' : 'hide'}`); },
    async back(id) { calls.push(`back:${id}`); },
    async forward(id) { calls.push(`forward:${id}`); },
    async reload(id) { calls.push(`reload:${id}`); },
    async stop(id) { calls.push(`stop:${id}`); },
    async find(id, query, opts) { calls.push(`find:${id}:${query}:${opts?.backwards ? 'prev' : 'next'}`); return findResult; },
    async close(id) { calls.push(`close:${id}`); },
    async state(id): Promise<BrowserPageState> {
      return {
        id, alive: false, visible: false, title: '', url: '', loading: false,
        canGoBack: false, canGoForward: false, error: null, x: 0, y: 0, width: 0, height: 0,
      };
    },
    async clearData() { calls.push('clearData'); },
    async openExternal(url) { external.push(url); },
  };
  const emit = (event: BrowserEvent) => listener?.(event);
  const emitState = (partial: Partial<BrowserPageState> & { id: string }) => emit({
    event: 'state',
    state: {
      alive: true, visible: true, title: '', url: '', loading: false,
      canGoBack: false, canGoForward: false, error: null, x: 0, y: 0, width: 320, height: 240,
      ...partial,
    },
  });
  return { api, calls, external, emit, emitState, setFindResult: (value: boolean) => { findResult = value; } };
}

function setupNative(root: TestElement, onTogglePanel?: () => void) {
  const view = document.createElement('div');
  root.append(view);
  const mock = createMockBrowser();
  const tab = createBrowserTab(view, {
    getOwnHref: () => 'http://127.0.0.1:4100/',
    getBrowser: () => mock.api,
    onTogglePanel,
  });
  tab.onShow();
  const [back, forward, reload] = requireAll(view, 'button');
  const address = requireElement<HTMLInputElement>(view, '.browser-address');
  const pane = requireElement<HTMLDialogElement>(view, '.browser-pane');
  return { view, tab, mock, back, forward, reload, address, pane };
}

function withNativeDOM(fn: (root: TestElement) => void | Promise<void>) {
  return withDOM(async root => {
    const prevElementFromPoint = document.elementFromPoint;
    document.elementFromPoint = () => null;
    try {
      await fn(root);
    } finally {
      document.elementFromPoint = prevElementFromPoint;
    }
  }, { requestAnimationFrame: () => 0, cancelAnimationFrame: () => {} });
}

test('native mode syncs navigation controls, title, loading state, and respects focused address bar', () => withNativeDOM(root => {
  const { tab, mock, back, forward, reload, address, pane } = setupNative(root);
  try {
    tab.open('3000');
    expect(mock.calls).toContain('navigate:chat-1:http://localhost:3000/');
    mock.emitState({
      id: 'chat-1',
      url: 'http://localhost:3000/dashboard',
      title: 'Dashboard',
      loading: true,
      canGoBack: true,
      canGoForward: false,
    });
    expect(back.disabled).toBe(false);
    expect(forward.disabled).toBe(true);
    expect(pane.getAttribute('aria-label')).toBe('Dashboard');
    expect(reload.getAttribute('aria-label')).toBe('Hentikan pemuatan');
    expect(address.value).toBe('http://localhost:3000/dashboard');
    click(reload);
    expect(mock.calls).toContain('stop:chat-1');

    address.value = 'typing...';
    address.focus();
    mock.emitState({ id: 'chat-1', url: 'http://localhost:3000/next', title: 'Next', loading: false });
    expect(address.value).toBe('typing...');
    expect(reload.getAttribute('aria-label')).toBe('Muat ulang halaman');
  } finally {
    tab.onHide();
  }
}));

test('native mode isolates chats and reloads URL after LRU eviction', () => withNativeDOM(root => {
  const { tab, mock } = setupNative(root);
  try {
    const chatA = { id: 'a' };
    const chatB = { id: 'b' };
    tab.setConversation(chatA);
    tab.open('3000');
    mock.emitState({ id: 'chat-2', url: 'http://localhost:3000/a' });

    tab.setConversation(chatB);
    expect(mock.calls.some(call => call.startsWith('close:'))).toBe(false);
    tab.open('4000');
    mock.emitState({ id: 'chat-3', url: 'http://localhost:4000/b' });

    // Evict chatA while chatB is active, then return to chatA.
    mock.emit({ event: 'evicted', id: 'chat-2' });
    mock.calls.length = 0;
    tab.setConversation(chatA);
    expect(mock.calls).toContain('navigate:chat-2:http://localhost:3000/a');
  } finally {
    tab.onHide();
  }
}));

test('native mode shows failed-load and blocked-download banners with retry and external actions', () => withNativeDOM(root => {
  const { view, tab, mock } = setupNative(root);
  try {
    tab.open('https://github.com/org/repo');
    mock.emitState({
      id: 'chat-1',
      url: 'https://github.com/org/repo',
      error: { url: 'https://github.com/org/repo', code: -1009, message: 'Offline' },
    });
    const banners = requireAll(view, '.browser-banner');
    expect(banners[0].hidden).toBe(false);
    expect(banners[0].textContent).toContain('Offline');
    click(requireElement(view, '.browser-failed-external'));
    expect(mock.external).toEqual(['https://github.com/org/repo']);
    click(requireElement(view, '.browser-retry'));
    expect(mock.calls).toContain('reload:chat-1');

    mock.emit({ event: 'download-blocked', id: 'chat-1', url: 'https://github.com/org/repo/file.zip' });
    expect(banners[1].hidden).toBe(false);
    click(requireElement(view, '.browser-download-external'));
    expect(mock.external).toContain('https://github.com/org/repo/file.zip');
    click(requireAll(banners[1], 'button')[1]);
    expect(banners[1].hidden).toBe(true);
  } finally {
    tab.onHide();
  }
}));

test('native mode handles find bar, escape order, toggle-panel, and reload shortcuts', () => withNativeDOM(async root => {
  let toggled = 0;
  const { view, tab, mock } = setupNative(root, () => { toggled += 1; });
  try {
    tab.open('3000');
    mock.emitState({ id: 'chat-1', url: 'http://localhost:3000/' });
    const expand = requireElement(view, '.browser-expand');
    const findBar = requireElement(view, '.browser-find');
    const findInput = requireElement<HTMLInputElement>(findBar, 'input');
    const findStatus = requireElement(view, '.browser-find-status');

    click(expand);
    expect(expand.getAttribute('aria-label')).toBe('Kembali ke panel');

    mock.emit({ event: 'shortcut', id: 'chat-1', action: 'find' });
    expect(findBar.hidden).toBe(false);
    findInput.value = 'missing';
    mock.setFindResult(false);
    findBar.dispatchEvent(new Event('submit', { cancelable: true }));
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(mock.calls).toContain('find:chat-1:missing:next');
    expect(findStatus.hidden).toBe(false);

    // First Esc closes the find bar without leaving fullscreen.
    mock.emit({ event: 'shortcut', id: 'chat-1', action: 'escape' });
    expect(findBar.hidden).toBe(true);
    expect(expand.getAttribute('aria-label')).toBe('Kembali ke panel');

    // Second Esc restores from fullscreen.
    mock.emit({ event: 'shortcut', id: 'chat-1', action: 'escape' });
    expect(expand.getAttribute('aria-label')).toBe('Layar penuh');

    mock.emit({ event: 'shortcut', id: 'chat-1', action: 'toggle-panel' });
    expect(toggled).toBe(1);
    mock.emit({ event: 'shortcut', id: 'chat-1', action: 'reload' });
    expect(mock.calls).toContain('reload:chat-1');
  } finally {
    tab.onHide();
  }
}));

test('phone frame only applies to the selected Expo web origin', () => withDOM(root => {
  const runBar = document.createElement('div');
  const tab = createBrowserTab(root, { runBar });
  tab.open('8081');
  runBar.dataset.phoneOrigin = 'http://localhost:8081';
  runBar.dispatchEvent(new Event('expo-preview'));
  expect(root.querySelector('.expo-preview')).not.toBeNull();
  tab.open('8082');
  expect(root.querySelector('.expo-preview')).toBeNull();
}));
