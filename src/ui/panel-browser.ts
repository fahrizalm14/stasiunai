// Browser tab: address bar, per-chat history, and a sandboxed frame for local servers and websites.

import { resolveBrowserUrl } from '../core/browser-url.js';
import { t } from '../core/i18n/index.js';
import { isTauri } from '../platform/tauri.js';
import { createNativeBrowserSurface } from './native-browser.js';
import { createExpandablePane } from './expandable-pane.js';
import { createIcon } from './icons.js';
import type { IconName } from './primitives.js';
import { panelLabel } from './panel-language.js';

interface BrowserHistory {
  entries: { url: string; local: boolean }[];
  index: number;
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
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'panel-icon-btn';
  panelLabel(button, 'title', key);
  panelLabel(button, 'aria-label', key);
  button.append(createIcon(icon, { size: 14 }));
  return button;
}

export function createBrowserTab(
  container: HTMLElement,
  { getOwnHref = () => globalThis.location?.href ?? '' }: { getOwnHref?: () => string } = {},
) {
  container.className = 'panel-tab-view panel-browser';

  const bar = document.createElement('form');
  bar.className = 'browser-bar';
  const backBtn = toolButton('chevron-left', 'panel.browser.back');
  const forwardBtn = toolButton('chevron-right', 'panel.browser.forward');
  const reloadBtn = toolButton('refresh', 'panel.browser.reload');
  const address = document.createElement('input');
  address.type = 'text';
  address.className = 'panel-input browser-address';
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

  const error = document.createElement('p');
  error.className = 'panel-status-msg is-error';
  error.setAttribute('role', 'alert');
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
  pane.append(bar, error, note, empty, stage);
  container.replaceChildren(pane);
  const { restore } = createExpandablePane(pane, expandBtn, expanded => {
    const key = expanded ? 'panel.browser.restore' : 'panel.browser.expand';
    panelLabel(expandBtn, 'title', key);
    panelLabel(expandBtn, 'aria-label', key);
    expandBtn.replaceChildren(createIcon(expanded ? 'minimize' : 'maximize', { size: 14 }));
  });

  const histories = new WeakMap<object, BrowserHistory>();
  const noChat = {};
  let owner: object = noChat;
  let frame: HTMLElement | null = null;
  // The Tauri app draws real web pages natively; other modes keep the iframe.
  const native = isTauri() ? createNativeBrowserSurface() : null;

  function history(): BrowserHistory {
    let found = histories.get(owner);
    if (!found) {
      found = { entries: [], index: -1 };
      histories.set(owner, found);
    }
    return found;
  }

  function setLoading(loading: boolean) {
    stage.setAttribute('aria-busy', String(loading));
    reloadBtn.classList.toggle('is-loading', loading);
  }

  function showError(code: string) {
    error.textContent = code ? t(`panel.browser.error_${code}`) : '';
    error.hidden = !code;
  }

  function render() {
    const { entries, index } = history();
    const page = entries[index];
    backBtn.disabled = index <= 0;
    forwardBtn.disabled = index >= entries.length - 1;
    reloadBtn.disabled = !page;
    external.hidden = !page;
    if (page) external.href = page.url;
    note.hidden = Boolean(native) || !page || page.local;
    empty.hidden = Boolean(page);
    stage.hidden = !page;
    address.value = page?.url ?? '';
    showError('');
  }

  function clearFrame() {
    frame = null;
    native?.setActive(false);
    stage.replaceChildren();
    setLoading(false);
  }

  /** A fresh frame per load keeps visited pages out of the app window's own back/forward history. */
  function load() {
    render();
    clearFrame();
    const { entries, index } = history();
    if (!entries[index]) return;
    if (native) {
      frame = native.element;
      stage.append(frame);
      native.load(entries[index].url);
      return;
    }
    const next = createBrowserFrame(entries[index].url);
    frame = next;
    setLoading(true);
    next.addEventListener('load', () => {
      if (frame === next) setLoading(false);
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
    if (state.entries[state.index]?.url !== target.url) {
      state.entries = [...state.entries.slice(0, state.index + 1), target];
      state.index = state.entries.length - 1;
    }
    load();
    return true;
  }

  function step(delta: number) {
    const state = history();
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
  reloadBtn.addEventListener('click', load);
  render();
  setLoading(false);

  return {
    open,
    /** Each chat keeps its own pages; the frame loads only once the tab is visible. */
    setConversation(conv: object | null | undefined) {
      const next = conv ?? noChat;
      if (next === owner) return;
      restore();
      owner = next;
      clearFrame();
      native?.close();
      render();
    },
    onShow() {
      if (!frame && history().entries.length) load();
      else if (frame) native?.setActive(true);
    },
    onHide() {
      restore();
      native?.setActive(false);
    },
  };
}
