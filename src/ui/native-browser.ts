// Placeholder of the native web views: keeps the active view on top of it, hides it under anything else,
// and forwards state, download-blocked, shortcut, and eviction events from the host.

import type { BrowserApi, BrowserArea, BrowserPageState } from '../platform/contract.js';

// A native view covers all HTML. Besides the sample points, check the middle of each of these.
const OVERLAYS = 'dialog[open], .popover-menu, .ui-popover-list, .resume-panel, .toast';
const INSET = 8;

/** True when the page shows something else than `surface` anywhere over it. */
export function isCovered(surface: HTMLElement, area: DOMRect): boolean {
  const xs = [area.left + INSET, area.left + area.width / 2, area.right - INSET];
  const ys = [area.top + INSET, area.top + area.height / 2, area.bottom - INSET];
  const points = xs.flatMap(x => ys.map(y => [x, y]));
  for (const overlay of document.querySelectorAll(OVERLAYS)) {
    const box = overlay.getBoundingClientRect();
    const left = Math.max(box.left, area.left);
    const right = Math.min(box.right, area.right);
    const top = Math.max(box.top, area.top);
    const bottom = Math.min(box.bottom, area.bottom);
    if (left < right && top < bottom) points.push([(left + right) / 2, (top + bottom) / 2]);
  }
  return points.some(([x, y]) => {
    const hit = document.elementFromPoint(x, y);
    return hit !== null && !surface.contains(hit);
  });
}

export interface NativeBrowserHandlers {
  onState: (state: BrowserPageState) => void;
  onDownloadBlocked: (id: string, url: string) => void;
  onShortcut: (id: string, action: 'escape' | 'find' | 'toggle-panel' | 'reload') => void;
  onEvicted: (id: string) => void;
}

export function createNativeBrowserSurface(browser: BrowserApi, handlers: NativeBrowserHandlers) {
  const element = document.createElement('div');
  element.className = 'browser-native';
  let activeId: string | null = null;
  let frame = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let sent = '';
  let polling = false;

  void browser.listen(event => {
    if (event.event === 'state') handlers.onState(event.state);
    else if (event.event === 'download-blocked') handlers.onDownloadBlocked(event.id, event.url);
    else if (event.event === 'shortcut') handlers.onShortcut(event.id, event.action);
    else if (event.event === 'evicted') handlers.onEvicted(event.id);
  }).catch(() => {});

  function place(id: string, area: BrowserArea | null) {
    const next = `${id}:${JSON.stringify(area)}`;
    if (next === sent) return;
    sent = next;
    void browser.place(id, area);
  }

  function stop() {
    cancelAnimationFrame(frame);
    clearTimeout(timer);
  }

  function syncPlacement(): boolean {
    if (!activeId) return false;
    const box = element.getBoundingClientRect();
    const shown = element.isConnected && box.width > 0 && box.height > 0 && !isCovered(element, box);
    place(activeId, shown ? { x: box.left, y: box.top, width: box.width, height: box.height } : null);
    return shown;
  }

  function pollState() {
    if (!activeId || polling) return;
    const id = activeId;
    polling = true;
    void browser.state(id)
      .then(state => {
        if (state.alive) handlers.onState(state);
      })
      .catch(() => {})
      .finally(() => { polling = false; });
  }

  // Panel resize, window zoom, fullscreen, the panel animation and overlays have no common event.
  // The timer backs up animation frames (which WebKit can pause) and catches SPA pushState/title changes.
  function followFrame() {
    stop();
    syncPlacement();
    frame = requestAnimationFrame(followFrame);
    timer = setTimeout(followTimer, 250);
  }

  function followTimer() {
    stop();
    if (syncPlacement()) pollState();
    frame = requestAnimationFrame(followFrame);
    timer = setTimeout(followTimer, 250);
  }

  function setActive(id: string | null) {
    const previous = activeId;
    stop();
    sent = '';
    if (previous && previous !== id) void browser.place(previous, null);
    activeId = id;
    if (id) {
      syncPlacement();
      frame = requestAnimationFrame(followFrame);
      timer = setTimeout(followTimer, 250);
    } else if (previous) {
      void browser.place(previous, null);
    }
  }

  return {
    element,
    setActive,
    load(id: string, url: string) {
      void browser.navigate(id, url);
      setActive(id);
    },
    back: (id: string) => void browser.back(id),
    forward: (id: string) => void browser.forward(id),
    reload: (id: string) => void browser.reload(id),
    stop: (id: string) => void browser.stop(id),
    find: (id: string, query: string, opts?: { backwards?: boolean; caseSensitive?: boolean }) =>
      browser.find(id, query, opts),
    close(id: string) {
      if (activeId === id) setActive(null);
      void browser.close(id);
    },
    state: (id: string) => browser.state(id),
    openExternal: (url: string) => void browser.openExternal(url),
    dispose() {
      setActive(null);
    },
  };
}
