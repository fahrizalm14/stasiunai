// Browser tab: address bar, per-chat history, and a native WKWebView pool (Tauri) or sandboxed iframe.

import type { AgentPage } from '../core/agent-browser/access.js';
import { resolveBrowserUrl } from '../core/browser-url.js';
import { t } from '../core/i18n/index.js';
import type { BrowserApi, BrowserLoadError, BrowserPageState } from '../platform/contract.js';
import { createNativeBrowserSurface } from './native-browser.js';
import { createExpandablePane } from './expandable-pane.js';
import { createIcon } from './icons.js';
import { createUiButton, createUiInput, createUiTextField, type IconName } from './primitives.js';
import { panelLabel } from './panel-language.js';

interface BrowserHistory {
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

export interface BrowserTabOptions {
  getOwnHref?: () => string;
  getBrowser?: () => BrowserApi | null;
  onTogglePanel?: () => void;
  /** Dev server controls shown under the address bar. */
  runBar?: HTMLElement;
  /** Shown while an agent uses the Browser or asks for a site. */
  agentBar?: HTMLElement;
  /** Called before the user opens an address. A promise delays the page until the agent's access has ended. */
  beforeOpen?: (owner: object, url: string) => Promise<void> | null;
}

export function createBrowserTab(
  container: HTMLElement,
  {
    getOwnHref = () => globalThis.location?.href ?? '',
    getBrowser = () => null,
    onTogglePanel,
    runBar,
    agentBar,
    beforeOpen,
  }: BrowserTabOptions = {},
) {
  container.className = 'panel-tab-view panel-browser';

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
  const external = document.createElement('a');
  external.className = 'panel-icon-btn';
  external.target = '_blank';
  external.rel = 'noopener noreferrer';
  panelLabel(external, 'title', 'panel.browser.external');
  panelLabel(external, 'aria-label', 'panel.browser.external');
  external.append(createIcon('external-link', { size: 14 }));
  const expandBtn = toolButton('maximize', 'panel.browser.expand');
  expandBtn.classList.add('browser-expand');
  bar.append(backBtn, forwardBtn, reloadBtn, address, external, expandBtn);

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
      const state = history();
      const api = getNative();
      if (!api) return;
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
      const state = history();
      const targetUrl = state.loadError?.url || state.lastUrl || currentUrl(state);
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
      const url = history().blockedDownload;
      if (url) getNative()?.openExternal(url);
    },
  });
  const downloadDismissBtn = toolButton('x', 'panel.browser.dismiss');
  downloadDismissBtn.addEventListener('click', () => {
    history().blockedDownload = null;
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
  pane.append(bar, ...(runBar ? [runBar] : []), ...(agentBar ? [agentBar] : []), findBar, error, loadErrorBox, downloadBox, note, empty, stage);
  container.replaceChildren(pane);

  const { restore } = createExpandablePane(pane, expandBtn, expanded => {
    const key = expanded ? 'panel.browser.restore' : 'panel.browser.expand';
    panelLabel(expandBtn, 'title', key);
    panelLabel(expandBtn, 'aria-label', key);
    expandBtn.replaceChildren(createIcon(expanded ? 'minimize' : 'maximize', { size: 14 }));
  });

  const histories = new WeakMap<object, BrowserHistory>();
  const historiesById = new Map<string, BrowserHistory>();
  const noChat = {};
  let nextChatSeq = 1;
  let owner: object = noChat;
  let visible = false;
  let frame: HTMLElement | null = null;
  let native: ReturnType<typeof createNativeBrowserSurface> | null = null;
  let boundApi: BrowserApi | null = null;

  function history(conv: object = owner): BrowserHistory {
    let found = histories.get(conv);
    if (!found) {
      const id = `chat-${nextChatSeq++}`;
      found = {
        id, entries: [], index: -1,
        alive: false, lastUrl: '', title: '', loading: false,
        canGoBack: false, canGoForward: false, loadError: null, blockedDownload: null,
      };
      histories.set(conv, found);
      historiesById.set(id, found);
    }
    return found;
  }

  function currentUrl(state: BrowserHistory): string {
    return state.lastUrl || state.entries[state.index]?.url || '';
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
    const query = findInput.value;
    if (!api || !query) {
      findStatus.hidden = true;
      return;
    }
    const matched = await api.find(history().id, query, { backwards }).catch(() => false);
    findStatus.textContent = matched ? '' : t('panel.browser.find_no_match');
    findStatus.hidden = matched;
  }

  function updatePhonePreview(url: string) {
    if (!runBar) return;
    const origin = URL.canParse(url) ? new URL(url).origin : '';
    runBar.dataset.pageOrigin = origin;
    stage.classList.toggle('expo-preview', Boolean(origin && runBar.dataset.phoneOrigin === origin));
  }
  runBar?.addEventListener('expo-preview', () => updatePhonePreview(currentUrl(history())));

  function renderNative(state: BrowserHistory) {
    const url = currentUrl(state);
    updatePhonePreview(url);
    const hasPage = Boolean(url);
    backBtn.disabled = !state.canGoBack;
    forwardBtn.disabled = !state.canGoForward;
    reloadBtn.disabled = !hasPage;
    external.hidden = !hasPage;
    if (hasPage) external.href = url;
    note.hidden = true;
    empty.hidden = hasPage;
    stage.hidden = !hasPage;
    if (document.activeElement !== address) address.value = url;
    address.title = state.title || url;
    pane.setAttribute('aria-label', state.title || 'Browser');
    setReloadButton(state.loading, true);
    if (state.loadError) {
      loadErrorText.textContent = t('panel.browser.load_failed', { message: state.loadError.message });
      loadErrorBox.hidden = false;
    } else {
      loadErrorBox.hidden = true;
    }
    if (state.blockedDownload) {
      downloadText.textContent = t('panel.browser.download_blocked', { url: state.blockedDownload });
      downloadBox.hidden = false;
    } else {
      downloadBox.hidden = true;
    }
    showError('');
  }

  function renderIframe(state: BrowserHistory) {
    const page = state.entries[state.index];
    updatePhonePreview(page?.url ?? '');
    backBtn.disabled = state.index <= 0;
    forwardBtn.disabled = state.index >= state.entries.length - 1;
    reloadBtn.disabled = !page;
    external.hidden = !page;
    if (page) external.href = page.url;
    note.hidden = !page || page.local;
    empty.hidden = Boolean(page);
    stage.hidden = !page;
    if (document.activeElement !== address) address.value = page?.url ?? '';
    address.title = page?.url ?? '';
    pane.setAttribute('aria-label', 'Browser');
    loadErrorBox.hidden = true;
    downloadBox.hidden = true;
    closeFindBar();
    showError('');
  }

  function render() {
    const state = history();
    if (getNative()) renderNative(state);
    else renderIframe(state);
  }

  function applyNativeState(page: BrowserPageState) {
    const state = historiesById.get(page.id);
    if (!state) return;
    state.alive = page.alive;
    state.title = page.title;
    if (page.url) state.lastUrl = page.url;
    state.loading = page.loading;
    state.canGoBack = page.canGoBack;
    state.canGoForward = page.canGoForward;
    state.loadError = page.error;
    if (state.id === history().id) renderNative(state);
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
        const state = historiesById.get(id);
        if (!state) return;
        state.blockedDownload = url;
        if (state.id === history().id) renderNative(state);
      },
      onShortcut(id, action) {
        if (id !== history().id) return;
        if (action === 'escape') {
          if (!findBar.hidden) closeFindBar();
          else restore(true);
        } else if (action === 'find') {
          findBar.hidden = false;
          findInput.focus();
          findInput.select();
        } else if (action === 'toggle-panel') {
          onTogglePanel?.();
        } else if (action === 'reload') {
          const current = history();
          if (current.alive) native?.reload(current.id);
          else if (current.lastUrl) native?.load(current.id, current.lastUrl);
        }
      },
      onEvicted(id) {
        const state = historiesById.get(id);
        if (state) state.alive = false;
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
    const state = history();
    const api = getNative();
    if (api) {
      const targetUrl = forceNavigate ? state.entries[state.index]?.url ?? state.lastUrl : currentUrl(state);
      renderNative(state);
      if (!targetUrl) {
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
    const page = state.entries[state.index];
    if (!page) return;
    const next = createBrowserFrame(page.url);
    frame = next;
    setReloadButton(true, false);
    next.addEventListener('load', () => {
      if (frame === next) setReloadButton(false, false);
    });
    stage.append(next);
  }

  function open(input: string): boolean {
    const target = resolveBrowserUrl(input, getOwnHref());
    if ('error' in target) {
      showError(target.error);
      return false;
    }
    const state = history();
    addEntry(state, target);
    const wait = beforeOpen?.(owner, target.url);
    if (!wait) {
      load(true);
      return true;
    }
    void wait.catch(() => {}).then(() => {
      if (state === history() && visible) load(true);
      // Another chat is shown by now; the address loads when the user returns.
      else state.alive = false;
    });
    return true;
  }

  function addEntry(state: BrowserHistory, target: { url: string; local: boolean }) {
    if (state.entries[state.index]?.url !== target.url) {
      state.entries = [...state.entries.slice(0, state.index + 1), target];
      state.index = state.entries.length - 1;
    }
    state.lastUrl = target.url;
    state.loadError = null;
    state.blockedDownload = null;
  }

  /** Read-only snapshot target for one chat. Does not create a history entry or mutate UI state. */
  function browserPage(conv: object): { id: string; alive: boolean; title: string; url: string } | null {
    const state = histories.get(conv);
    if (!state?.alive) return null;
    const url = currentUrl(state);
    if (!url) return null;
    return { id: state.id, alive: state.alive, title: state.title, url };
  }

  /** The page of one chat, for an agent. It also works while another chat or tab is shown. */
  function agentPage(conv: object): AgentPage {
    const state = history(conv);
    return {
      id: state.id,
      url: () => currentUrl(state) || null,
      async navigate(url) {
        // The surface also receives the state events, so it has to exist before the page loads.
        const target = resolveBrowserUrl(url, getOwnHref());
        if (!getNative() || !boundApi || 'error' in target) throw new Error(t('panel.browser.error_invalid'));
        addEntry(state, target);
        await boundApi.navigate(state.id, target.url);
        state.alive = true;
        state.loading = true;
        if (state !== history()) return;
        if (visible) load(false);
        else render();
      },
    };
  }

  function step(delta: number) {
    const state = history();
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

  bar.addEventListener('submit', event => {
    event.preventDefault();
    open(address.value);
  });
  backBtn.addEventListener('click', () => step(-1));
  forwardBtn.addEventListener('click', () => step(1));
  reloadBtn.addEventListener('click', () => {
    const state = history();
    const api = getNative();
    if (api) {
      if (state.loading) api.stop(state.id);
      else if (state.alive) api.reload(state.id);
      else if (currentUrl(state)) api.load(state.id, currentUrl(state));
      return;
    }
    load();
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
    /** Each chat keeps its own pages; native webviews stay alive in the host LRU pool until evicted. */
    setConversation(conv: object | null | undefined) {
      const next = conv ?? noChat;
      if (next === owner) return;
      restore();
      closeFindBar();
      owner = next;
      clearStage();
      render();
      if (visible && currentUrl(history())) load(false);
    },
    onShow() {
      visible = true;
      const state = history();
      if (getNative()) {
        if (currentUrl(state)) load(false);
        else renderNative(state);
      } else if (!frame && state.entries.length) {
        load();
      }
    },
    onHide() {
      visible = false;
      restore();
      native?.setActive(null);
    },
  };
}
