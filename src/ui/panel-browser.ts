// Browser tab: per-chat tab strip, address bar, history, element picker, and native WKWebView pool or iframe.

import type { AgentPage, AgentTabInfo } from '../core/agent-browser/access.js';
import { resolveBrowserUrl } from '../core/browser-url.js';
import { t } from '../core/i18n/index.js';
import type { AgentBrowserApi } from '../platform/agent-browser.js';
import type { BrowserApi, BrowserLoadError, BrowserPageState } from '../platform/contract.js';
import { createBrowserPicker } from './browser-picker.js';
import { createExpandablePane } from './expandable-pane.js';
import { createIcon } from './icons.js';
import { createNativeBrowserSurface } from './native-browser.js';
import { panelLabel } from './panel-language.js';
import { createUiButton, createUiInput, createUiTextField, type IconName } from './primitives.js';

export const MAX_BROWSER_TABS = 5;

interface BrowserTabState {
  id: string;
  entries: { url: string; local: boolean }[];
  index: number;
  // Native WKWebView state mirrored from host events.
  alive: boolean;
  lastUrl: string;
  title: string;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  loadError: BrowserLoadError | null;
  blockedDownload: string | null;
}

interface ChatBrowserState {
  tabs: BrowserTabState[];
  activeTabId: string;
  agentTabId: string | null;
}

// Modern apps need their real origin for module scripts, storage and HMR. resolveBrowserUrl refuses the
// app's own origin, so `allow-same-origin` never gives a page access to StasiunAI. Top navigation stays blocked.
const SANDBOX = [
  'allow-scripts', 'allow-same-origin', 'allow-forms', 'allow-modals',
  'allow-popups', 'allow-popups-to-escape-sandbox',
].join(' ');

function createBrowserFrame(url: string) {
  const frame = document.createElement('iframe');
  frame.className = 'browser-frame';
  frame.setAttribute('sandbox', SANDBOX);
  frame.setAttribute('allow', 'clipboard-write; fullscreen');
  frame.setAttribute('title', url);
  frame.referrerPolicy = 'no-referrer';
  frame.src = url;
  return frame;
}

function toolButton(icon: IconName, key: string) {
  const button = createUiButton({ variant: 'custom', className: 'panel-icon-btn' });
  panelLabel(button, 'title', key);
  panelLabel(button, 'aria-label', key);
  button.append(createIcon(icon, { size: 14 }));
  return button;
}

function tabLabel(tab: BrowserTabState): string {
  if (tab.title) return tab.title;
  const url = tab.lastUrl || tab.entries[tab.index]?.url || '';
  if (!url) return t('panel.browser.tab_untitled');
  try {
    const parsed = new URL(url);
    return parsed.host || url;
  } catch {
    return url;
  }
}

export interface BrowserTabOptions {
  getOwnHref?: () => string;
  getBrowser?: () => BrowserApi | null;
  getAgentBrowser?: () => AgentBrowserApi | null;
  onTogglePanel?: () => void;
  /** Dev server controls shown under the address bar. */
  runBar?: HTMLElement;
  /** Shown while an agent uses the Browser or asks for a site. */
  agentBar?: HTMLElement;
  /** Called before the user opens an address. A promise delays the page until the agent's access has ended. */
  beforeOpen?: (owner: object, url: string) => Promise<void> | null;
  /** True while the agent is actively using Browser in `owner`. */
  isAgentActive?: (owner: object) => boolean;
  /** Called with an untrusted element snippet when the user picks an element on the page. */
  onPickElement?: (snippet: string) => void;
}

export function createBrowserTab(
  container: HTMLElement,
  {
    getOwnHref = () => globalThis.location?.href ?? '',
    getBrowser = () => null,
    getAgentBrowser = () => null,
    onTogglePanel,
    runBar,
    agentBar,
    beforeOpen,
    isAgentActive,
    onPickElement,
  }: BrowserTabOptions = {},
) {
  container.className = 'panel-tab-view panel-browser';

  const tabsBar = document.createElement('div');
  tabsBar.className = 'browser-tabs';
  tabsBar.setAttribute('role', 'tablist');
  const tabsList = document.createElement('div');
  tabsList.className = 'browser-tabs-list';
  tabsList.style.cssText = 'display:flex;align-items:center;gap:2px;flex:1;min-width:0;';
  const addTabBtn = toolButton('plus', 'panel.browser.new_tab');
  addTabBtn.classList.add('browser-tab-add');
  tabsBar.append(tabsList, addTabBtn);

  const bar = document.createElement('form');
  bar.className = 'browser-bar';
  const backBtn = toolButton('chevron-left', 'panel.browser.back');
  const forwardBtn = toolButton('chevron-right', 'panel.browser.forward');
  const reloadBtn = toolButton('refresh', 'panel.browser.reload');
  const address = createUiTextField('text', 'panel-input browser-address');
  address.placeholder = 'localhost:5173';
  address.spellcheck = false;
  address.setAttribute('inputmode', 'url');
  address.setAttribute('autocapitalize', 'off');
  address.setAttribute('autocomplete', 'off');
  panelLabel(address, 'aria-label', 'panel.browser.address');
  const pickBtn = toolButton('crosshair', 'panel.browser.pick_element');
  pickBtn.classList.add('browser-pick-btn');
  pickBtn.hidden = true;
  const external = document.createElement('a');
  external.className = 'panel-icon-btn';
  external.target = '_blank';
  external.rel = 'noopener noreferrer';
  panelLabel(external, 'title', 'panel.browser.external');
  panelLabel(external, 'aria-label', 'panel.browser.external');
  external.append(createIcon('external-link', { size: 14 }));
  const expandBtn = toolButton('maximize', 'panel.browser.expand');
  expandBtn.classList.add('browser-expand');
  bar.append(backBtn, forwardBtn, reloadBtn, address, pickBtn, external, expandBtn);

  // Picker banner while the user selects an element in the page.
  const pickBanner = document.createElement('div');
  pickBanner.className = 'browser-banner';
  pickBanner.setAttribute('role', 'status');
  pickBanner.hidden = true;
  const pickHint = document.createElement('p');
  pickHint.className = 'browser-banner-text';
  panelLabel(pickHint, 'textContent', 'panel.browser.pick_hint');
  const pickCancelBtn = createUiButton({
    label: t('panel.browser.dismiss'),
    size: 'sm',
    variant: 'ghost',
    onClick: () => picker.cancel(),
  });
  pickBanner.append(pickHint, pickCancelBtn);

  // Inline find bar (opened via ⌘F in native WKWebView mode).
  const findBar = document.createElement('form');
  findBar.className = 'browser-find';
  findBar.hidden = true;
  const findField = createUiInput({
    type: 'text',
    className: 'browser-find-input',
    placeholder: t('panel.browser.find'),
    ariaLabel: t('panel.browser.find'),
  });
  const findInput = findField.input;
  const findStatus = document.createElement('span');
  findStatus.className = 'browser-find-status';
  findStatus.hidden = true;
  const findPrev = toolButton('arrow-up', 'panel.browser.find_prev');
  const findNext = toolButton('arrow-down', 'panel.browser.find_next');
  const findClose = toolButton('x', 'panel.browser.find_close');
  findBar.append(findField.el, findStatus, findPrev, findNext, findClose);

  const error = document.createElement('p');
  error.className = 'panel-status-msg is-error';
  error.setAttribute('role', 'alert');
  error.hidden = true;

  // Failed-load banner (native mode).
  const loadErrorBox = document.createElement('div');
  loadErrorBox.className = 'browser-banner is-error';
  loadErrorBox.setAttribute('role', 'alert');
  loadErrorBox.hidden = true;
  const loadErrorText = document.createElement('p');
  loadErrorText.className = 'browser-banner-text';
  const loadErrorActions = document.createElement('div');
  loadErrorActions.className = 'browser-banner-actions';
  const retryBtn = createUiButton({
    label: t('panel.browser.retry'),
    size: 'sm',
    className: 'browser-retry',
    onClick: () => {
      const state = activeTab();
      const api = getNative();
      if (!state || !api) return;
      const targetUrl = state.loadError?.url || state.lastUrl || currentUrl(state);
      state.loadError = null;
      renderNative(state);
      if (state.alive) api.reload(state.id);
      else if (targetUrl) api.load(state.id, targetUrl);
    },
  });
  const openFailedExternalBtn = createUiButton({
    label: t('panel.browser.external'),
    size: 'sm',
    variant: 'ghost',
    className: 'browser-failed-external',
    onClick: () => {
      const state = activeTab();
      const targetUrl = state?.loadError?.url || state?.lastUrl || (state ? currentUrl(state) : '');
      if (targetUrl) getNative()?.openExternal(targetUrl);
    },
  });
  loadErrorActions.append(retryBtn, openFailedExternalBtn);
  loadErrorBox.append(loadErrorText, loadErrorActions);

  // Blocked download banner (native mode).
  const downloadBox = document.createElement('div');
  downloadBox.className = 'browser-banner';
  downloadBox.hidden = true;
  const downloadText = document.createElement('p');
  downloadText.className = 'browser-banner-text';
  const downloadActions = document.createElement('div');
  downloadActions.className = 'browser-banner-actions';
  const downloadOpenBtn = createUiButton({
    label: t('panel.browser.external'),
    size: 'sm',
    className: 'browser-download-external',
    onClick: () => {
      const url = activeTab()?.blockedDownload;
      if (url) getNative()?.openExternal(url);
    },
  });
  const downloadDismissBtn = toolButton('x', 'panel.browser.dismiss');
  downloadDismissBtn.addEventListener('click', () => {
    const state = activeTab();
    if (state) state.blockedDownload = null;
    downloadBox.hidden = true;
  });
  downloadActions.append(downloadOpenBtn, downloadDismissBtn);
  downloadBox.append(downloadText, downloadActions);

  const note = document.createElement('p');
  note.className = 'panel-toolbar-note browser-note';
  panelLabel(note, 'textContent', 'panel.browser.blocked_hint');
  const empty = document.createElement('div');
  empty.className = 'panel-empty';
  panelLabel(empty, 'textContent', 'panel.browser.empty');
  const stage = document.createElement('div');
  stage.className = 'browser-stage';
  const pane = document.createElement('dialog');
  pane.className = 'artifact-preview-pane browser-pane';
  pane.setAttribute('aria-label', 'Browser');
  pane.open = true;
  pane.append(
    tabsBar,
    bar,
    ...(runBar ? [runBar] : []),
    ...(agentBar ? [agentBar] : []),
    pickBanner,
    findBar,
    error,
    loadErrorBox,
    downloadBox,
    note,
    empty,
    stage,
  );
  container.replaceChildren(pane);

  const { restore } = createExpandablePane(pane, expandBtn, expanded => {
    const key = expanded ? 'panel.browser.restore' : 'panel.browser.expand';
    panelLabel(expandBtn, 'title', key);
    panelLabel(expandBtn, 'aria-label', key);
    expandBtn.replaceChildren(createIcon(expanded ? 'minimize' : 'maximize', { size: 14 }));
  });

  const chats = new WeakMap<object, ChatBrowserState>();
  const chatSeqs = new WeakMap<object, number>();
  const tabsById = new Map<string, { conv: object; tab: BrowserTabState }>();
  const noChat = {};
  let nextChatSeq = 1;
  let nextTabSeq = 1;
  let owner: object = noChat;
  let visible = false;
  let frame: HTMLElement | null = null;
  let native: ReturnType<typeof createNativeBrowserSurface> | null = null;
  let boundApi: BrowserApi | null = null;

  const picker = createBrowserPicker({
    getApi: getAgentBrowser,
    onPicked: snippet => onPickElement?.(snippet),
    onStateChange(active) {
      pickBanner.hidden = !active;
      pickBtn.classList.toggle('is-active', active);
      pickBtn.setAttribute('aria-pressed', String(active));
      const key = active ? 'panel.browser.pick_cancel' : 'panel.browser.pick_element';
      panelLabel(pickBtn, 'title', key);
      panelLabel(pickBtn, 'aria-label', key);
    },
  });

  function createTab(conv: object): BrowserTabState {
    let chatNum = chatSeqs.get(conv);
    if (!chatNum) {
      chatNum = nextChatSeq++;
      chatSeqs.set(conv, chatNum);
    }
    const id = `chat-${chatNum}-tab-${nextTabSeq++}`;
    const tab: BrowserTabState = {
      id, entries: [], index: -1,
      alive: false, lastUrl: '', title: '', loading: false,
      canGoBack: false, canGoForward: false, loadError: null, blockedDownload: null,
    };
    tabsById.set(id, { conv, tab });
    return tab;
  }

  function chatState(conv: object = owner): ChatBrowserState {
    let found = chats.get(conv);
    if (!found) {
      const first = createTab(conv);
      found = { tabs: [first], activeTabId: first.id, agentTabId: null };
      chats.set(conv, found);
    }
    return found;
  }

  function activeTab(conv: object = owner): BrowserTabState | null {
    const chat = chatState(conv);
    return chat.tabs.find(tab => tab.id === chat.activeTabId) ?? null;
  }

  function ensureActiveTab(conv: object = owner): BrowserTabState {
    const chat = chatState(conv);
    const existing = chat.tabs.find(tab => tab.id === chat.activeTabId);
    if (existing) return existing;
    const fresh = createTab(conv);
    chat.tabs.push(fresh);
    chat.activeTabId = fresh.id;
    return fresh;
  }

  function agentTab(conv: object): BrowserTabState {
    const chat = chatState(conv);
    const pinned = chat.agentTabId ? chat.tabs.find(tab => tab.id === chat.agentTabId) : null;
    if (pinned) return pinned;
    const active = chat.tabs.find(tab => tab.id === chat.activeTabId);
    if (active) return active;
    const fresh = createTab(conv);
    chat.tabs.push(fresh);
    chat.activeTabId = fresh.id;
    return fresh;
  }

  function currentUrl(state: BrowserTabState | null): string {
    return state ? (state.lastUrl || state.entries[state.index]?.url || '') : '';
  }

  function setReloadButton(loading: boolean, nativeMode: boolean) {
    stage.setAttribute('aria-busy', String(loading));
    const showStop = nativeMode && loading;
    reloadBtn.classList.toggle('is-loading', !nativeMode && loading);
    const key = showStop ? 'panel.browser.stop' : 'panel.browser.reload';
    panelLabel(reloadBtn, 'title', key);
    panelLabel(reloadBtn, 'aria-label', key);
    reloadBtn.replaceChildren(createIcon(showStop ? 'square' : 'refresh', { size: 14 }));
  }

  function showError(code: string) {
    error.textContent = code ? t(`panel.browser.error_${code}`) : '';
    error.hidden = !code;
  }

  function closeFindBar() {
    findBar.hidden = true;
    findStatus.hidden = true;
    findStatus.textContent = '';
  }

  async function runFind(backwards = false) {
    const api = getNative();
    const tab = activeTab();
    const query = findInput.value;
    if (!api || !tab || !query) {
      findStatus.hidden = true;
      return;
    }
    const matched = await api.find(tab.id, query, { backwards }).catch(() => false);
    findStatus.textContent = matched ? '' : t('panel.browser.find_no_match');
    findStatus.hidden = matched;
  }

  function updatePhonePreview(url: string) {
    if (!runBar) return;
    const origin = URL.canParse(url) ? new URL(url).origin : '';
    runBar.dataset.pageOrigin = origin;
    stage.classList.toggle('expo-preview', Boolean(origin && runBar.dataset.phoneOrigin === origin));
  }
  runBar?.addEventListener('expo-preview', () => updatePhonePreview(currentUrl(activeTab())));

  function renderTabs() {
    const chat = chatState();
    const agentLive = Boolean(isAgentActive?.(owner));
    const nodes = chat.tabs.map(tab => {
      const wrap = document.createElement('div');
      const isSelected = tab.id === chat.activeTabId;
      wrap.className = isSelected ? 'browser-tab is-active' : 'browser-tab';
      wrap.dataset.tabId = tab.id;

      const select = createUiButton({ variant: 'custom', className: 'browser-tab-select' });
      select.setAttribute('role', 'tab');
      select.setAttribute('aria-selected', String(isSelected));
      const title = document.createElement('span');
      title.className = 'browser-tab-title';
      title.textContent = tabLabel(tab);
      select.title = tab.title || currentUrl(tab) || t('panel.browser.tab_untitled');

      if (chat.agentTabId === tab.id) {
        const badge = document.createElement('span');
        badge.className = agentLive ? 'browser-tab-agent is-live' : 'browser-tab-agent';
        badge.title = t('panel.browser.tab_agent');
        badge.setAttribute('aria-label', t('panel.browser.tab_agent'));
        badge.append(createIcon('bot', { size: 12 }));
        select.append(badge);
      }
      select.append(title);
      select.addEventListener('click', () => selectUserTab(tab.id));

      const closeBtn = createUiButton({
        variant: 'custom',
        className: 'browser-tab-close',
        ariaLabel: t('panel.browser.close_tab'),
        title: t('panel.browser.close_tab'),
      });
      closeBtn.append(createIcon('x', { size: 12 }));
      closeBtn.addEventListener('click', event => {
        event.stopPropagation();
        closeUserTab(tab.id);
      });

      wrap.append(select, closeBtn);
      return wrap;
    });
    tabsList.replaceChildren(...nodes);
    const atLimit = chat.tabs.length >= MAX_BROWSER_TABS;
    addTabBtn.disabled = atLimit;
    addTabBtn.title = atLimit
      ? t('panel.browser.tab_limit', { max: MAX_BROWSER_TABS })
      : t('panel.browser.new_tab');
  }

  function updatePickButton(state: BrowserTabState | null, nativeMode: boolean) {
    const canPick = nativeMode && Boolean(state && currentUrl(state) && getAgentBrowser()?.pickStart && getAgentBrowser()?.pickPoll);
    pickBtn.hidden = !canPick;
    pickBtn.disabled = !state?.alive;
    if (!canPick && picker.isActive()) picker.cancel();
  }

  function renderNative(state: BrowserTabState | null) {
    const url = currentUrl(state);
    updatePhonePreview(url);
    const hasPage = Boolean(state && url);
    backBtn.disabled = !state?.canGoBack;
    forwardBtn.disabled = !state?.canGoForward;
    reloadBtn.disabled = !hasPage;
    external.hidden = !hasPage;
    if (hasPage) external.href = url;
    note.hidden = true;
    empty.hidden = hasPage;
    stage.hidden = !hasPage;
    if (document.activeElement !== address) address.value = url;
    address.title = state?.title || url;
    pane.setAttribute('aria-label', state?.title || 'Browser');
    setReloadButton(Boolean(state?.loading), true);
    updatePickButton(state, true);
    if (state?.loadError) {
      loadErrorText.textContent = t('panel.browser.load_failed', { message: state.loadError.message });
      loadErrorBox.hidden = false;
    } else {
      loadErrorBox.hidden = true;
    }
    if (state?.blockedDownload) {
      downloadText.textContent = t('panel.browser.download_blocked', { url: state.blockedDownload });
      downloadBox.hidden = false;
    } else {
      downloadBox.hidden = true;
    }
    showError('');
  }

  function renderIframe(state: BrowserTabState | null) {
    const page = state?.entries[state.index];
    updatePhonePreview(page?.url ?? '');
    backBtn.disabled = !state || state.index <= 0;
    forwardBtn.disabled = !state || state.index >= state.entries.length - 1;
    reloadBtn.disabled = !page;
    external.hidden = !page;
    if (page) external.href = page.url;
    note.hidden = !page || page.local;
    empty.hidden = Boolean(page);
    stage.hidden = !page;
    if (document.activeElement !== address) address.value = page?.url ?? '';
    address.title = page?.url ?? '';
    pane.setAttribute('aria-label', 'Browser');
    updatePickButton(state, false);
    loadErrorBox.hidden = true;
    downloadBox.hidden = true;
    closeFindBar();
    showError('');
  }

  function render() {
    renderTabs();
    const state = activeTab();
    if (getNative()) renderNative(state);
    else renderIframe(state);
  }

  function applyNativeState(page: BrowserPageState) {
    const found = tabsById.get(page.id);
    if (!found) return;
    const { conv, tab } = found;
    tab.alive = page.alive;
    tab.title = page.title;
    if (page.url) tab.lastUrl = page.url;
    tab.loading = page.loading;
    tab.canGoBack = page.canGoBack;
    tab.canGoForward = page.canGoForward;
    tab.loadError = page.error;
    if (conv !== owner) return;
    renderTabs();
    if (tab.id === activeTab()?.id) renderNative(tab);
  }

  function getNative() {
    const api = getBrowser();
    if (!api) return null;
    if (native && boundApi === api) return native;
    native?.dispose();
    boundApi = api;
    native = createNativeBrowserSurface(api, {
      onState: applyNativeState,
      onDownloadBlocked(id, url) {
        const found = tabsById.get(id);
        if (!found) return;
        found.tab.blockedDownload = url;
        if (found.conv === owner && id === activeTab()?.id) renderNative(found.tab);
      },
      onShortcut(id, action) {
        const current = activeTab();
        if (!current || id !== current.id) return;
        if (action === 'escape') {
          if (picker.isActive()) picker.cancel();
          else if (!findBar.hidden) closeFindBar();
          else restore(true);
        } else if (action === 'find') {
          findBar.hidden = false;
          findInput.focus();
          findInput.select();
        } else if (action === 'toggle-panel') {
          onTogglePanel?.();
        } else if (action === 'reload') {
          if (current.alive) native?.reload(current.id);
          else if (current.lastUrl) native?.load(current.id, current.lastUrl);
        }
      },
      onEvicted(id) {
        const found = tabsById.get(id);
        if (found) found.tab.alive = false;
      },
    });
    return native;
  }

  function clearStage() {
    frame = null;
    native?.setActive(null);
    stage.replaceChildren();
    setReloadButton(false, Boolean(getNative()));
  }

  /** A fresh iframe per load keeps visited pages out of the app window's own back/forward history. */
  function load(forceNavigate = false) {
    renderTabs();
    const state = activeTab();
    const api = getNative();
    if (api) {
      const targetUrl = state
        ? (forceNavigate ? state.entries[state.index]?.url ?? state.lastUrl : currentUrl(state))
        : '';
      renderNative(state);
      if (!state || !targetUrl) {
        clearStage();
        return;
      }
      if (frame !== api.element) {
        frame = api.element;
        stage.replaceChildren(frame);
      }
      if (forceNavigate || !state.alive) {
        state.loadError = null;
        state.blockedDownload = null;
        state.lastUrl = targetUrl;
        api.load(state.id, targetUrl);
      } else {
        api.setActive(state.id);
      }
      return;
    }
    renderIframe(state);
    clearStage();
    const page = state?.entries[state.index];
    if (!page) return;
    const next = createBrowserFrame(page.url);
    frame = next;
    setReloadButton(true, false);
    next.addEventListener('load', () => {
      if (frame === next) setReloadButton(false, false);
    });
    stage.append(next);
  }

  function selectUserTab(tabId: string) {
    const chat = chatState();
    if (chat.activeTabId === tabId || !chat.tabs.some(tab => tab.id === tabId)) return;
    if (picker.isActive()) picker.cancel();
    closeFindBar();
    chat.activeTabId = tabId;
    if (visible) load(false);
    else render();
  }

  function addUserTab() {
    const chat = chatState();
    if (chat.tabs.length >= MAX_BROWSER_TABS) return;
    if (picker.isActive()) picker.cancel();
    closeFindBar();
    const next = createTab(owner);
    chat.tabs.push(next);
    chat.activeTabId = next.id;
    clearStage();
    render();
    address.focus();
  }

  function closeUserTab(tabId: string) {
    const chat = chatState();
    const idx = chat.tabs.findIndex(tab => tab.id === tabId);
    if (idx < 0) return;
    if (picker.activeTabId() === tabId) picker.cancel();
    const [removed] = chat.tabs.splice(idx, 1);
    if (!removed) return;
    tabsById.delete(removed.id);
    if (chat.agentTabId === removed.id) chat.agentTabId = null;
    native?.close(removed.id);
    if (chat.activeTabId === removed.id) {
      closeFindBar();
      const next = chat.tabs[idx] ?? chat.tabs[idx - 1] ?? null;
      chat.activeTabId = next?.id ?? '';
      clearStage();
    }
    if (visible && activeTab() && currentUrl(activeTab())) load(false);
    else render();
  }

  function open(input: string): boolean {
    const target = resolveBrowserUrl(input, getOwnHref());
    if ('error' in target) {
      showError(target.error);
      return false;
    }
    const state = ensureActiveTab();
    addEntry(state, target);
    const wait = beforeOpen?.(owner, target.url);
    if (!wait) {
      load(true);
      return true;
    }
    void wait.catch(() => {}).then(() => {
      if (state === activeTab() && visible) load(true);
      // Another chat or tab is shown by now; the address loads when the user returns.
      else state.alive = false;
    });
    return true;
  }

  function addEntry(state: BrowserTabState, target: { url: string; local: boolean }) {
    if (state.entries[state.index]?.url !== target.url) {
      state.entries = [...state.entries.slice(0, state.index + 1), target];
      state.index = state.entries.length - 1;
    }
    state.lastUrl = target.url;
    state.loadError = null;
    state.blockedDownload = null;
  }

  /** Read-only snapshot target for one chat: the tab the user has selected. Does not create a history entry or mutate UI state. */
  function browserPage(conv: object): { id: string; alive: boolean; title: string; url: string } | null {
    const chat = chats.get(conv);
    const state = chat?.tabs.find(tab => tab.id === chat.activeTabId);
    if (!state?.alive) return null;
    const url = currentUrl(state);
    if (!url) return null;
    return { id: state.id, alive: state.alive, title: state.title, url };
  }

  /** Tabs and active agent page of one chat. Switching the user's tab never moves the agent. */
  function agentPage(conv: object): AgentPage {
    const chat = chatState(conv);
    const tab = agentTab(conv);
    return {
      id: tab.id,
      url: () => currentUrl(tab) || null,
      async navigate(url) {
        // The surface also receives the state events, so it has to exist before the page loads.
        const target = resolveBrowserUrl(url, getOwnHref());
        if (!getNative() || !boundApi || 'error' in target) throw new Error(t('panel.browser.error_invalid'));
        chat.agentTabId = tab.id;
        addEntry(tab, target);
        await boundApi.navigate(tab.id, target.url);
        tab.alive = true;
        tab.loading = true;
        if (conv !== owner) return;
        if (tab.id === chat.activeTabId && visible) load(false);
        else renderTabs();
      },
      listTabs: (): AgentTabInfo[] => {
        const effectiveAgentId = chat.agentTabId ?? chat.activeTabId;
        return chat.tabs.map(item => ({
          id: item.id,
          title: item.title,
          url: currentUrl(item),
          activeForAgent: item.id === effectiveAgentId,
          activeForUser: item.id === chat.activeTabId,
        }));
      },
      openTab() {
        if (chat.tabs.length >= MAX_BROWSER_TABS) {
          return { error: `Maximum ${MAX_BROWSER_TABS} tabs per chat. Close a tab before opening another.` };
        }
        const next = createTab(conv);
        chat.tabs.push(next);
        chat.agentTabId = next.id;
        if (!chat.activeTabId) chat.activeTabId = next.id;
        if (conv === owner) renderTabs();
        return { id: next.id };
      },
      selectTab(tabId) {
        const found = chat.tabs.find(item => item.id === tabId);
        if (!found) return false;
        chat.agentTabId = found.id;
        if (conv === owner) renderTabs();
        return true;
      },
      async back() {
        if (!getNative() || !boundApi) throw new Error(t('panel.browser.error_invalid'));
        chat.agentTabId = tab.id;
        await boundApi.back(tab.id);
      },
      async forward() {
        if (!getNative() || !boundApi) throw new Error(t('panel.browser.error_invalid'));
        chat.agentTabId = tab.id;
        await boundApi.forward(tab.id);
      },
    };
  }

  function step(delta: number) {
    const state = activeTab();
    if (!state) return;
    const api = getNative();
    if (api) {
      if (delta < 0) api.back(state.id);
      else api.forward(state.id);
      return;
    }
    if (!state.entries[state.index + delta]) return;
    state.index += delta;
    load();
  }

  addTabBtn.addEventListener('click', addUserTab);
  bar.addEventListener('submit', event => {
    event.preventDefault();
    open(address.value);
  });
  backBtn.addEventListener('click', () => step(-1));
  forwardBtn.addEventListener('click', () => step(1));
  reloadBtn.addEventListener('click', () => {
    const state = activeTab();
    if (!state) return;
    const api = getNative();
    if (api) {
      if (state.loading) api.stop(state.id);
      else if (state.alive) api.reload(state.id);
      else if (currentUrl(state)) api.load(state.id, currentUrl(state));
      return;
    }
    load();
  });
  pickBtn.addEventListener('click', () => {
    const state = activeTab();
    if (state?.alive) void picker.toggle(state.id);
  });
  external.addEventListener('click', event => {
    const api = getNative();
    if (!api || !external.href) return;
    event.preventDefault();
    api.openExternal(external.href);
  });
  findBar.addEventListener('submit', event => {
    event.preventDefault();
    void runFind(false);
  });
  findPrev.addEventListener('click', () => { void runFind(true); });
  findNext.addEventListener('click', () => { void runFind(false); });
  findClose.addEventListener('click', closeFindBar);
  findInput.addEventListener('keydown', event => {
    if (event.key === 'Escape') {
      event.preventDefault();
      closeFindBar();
    } else if (event.key === 'Enter' && event.shiftKey) {
      event.preventDefault();
      void runFind(true);
    }
  });
  render();

  return {
    open,
    agentPage,
    browserPage,
    /** Each chat keeps its own tabs; native webviews stay alive in the host LRU pool until evicted or closed. */
    setConversation(conv: object | null | undefined) {
      const next = conv ?? noChat;
      if (next === owner) return;
      if (picker.isActive()) picker.cancel();
      restore();
      closeFindBar();
      owner = next;
      clearStage();
      render();
      if (visible && currentUrl(activeTab())) load(false);
    },
    onShow() {
      visible = true;
      const state = activeTab();
      if (getNative()) {
        if (currentUrl(state)) load(false);
        else render();
      } else if (!frame && state?.entries.length) {
        load();
      } else {
        renderTabs();
      }
    },
    onHide() {
      visible = false;
      if (picker.isActive()) picker.cancel();
      restore();
      native?.setActive(null);
    },
  };
}
