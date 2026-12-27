// Placeholder of the native web view: keeps the view on top of it, and hides it under anything else.

import { tauriBrowser, type BrowserArea } from '../platform/tauri.js';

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

export function createNativeBrowserSurface() {
  const element = document.createElement('div');
  element.className = 'browser-native';
  let frame = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let sent = '';

  function place(area: BrowserArea | null) {
    const next = JSON.stringify(area);
    if (next === sent) return;
    sent = next;
    void tauriBrowser.place(area);
  }

  function stop() {
    cancelAnimationFrame(frame);
    clearTimeout(timer);
  }

  // Panel resize, window zoom, fullscreen, the panel animation and overlays have no common event.
  // The timer backs up animation frames, which WebKit can pause.
  function follow() {
    stop();
    const box = element.getBoundingClientRect();
    const shown = element.isConnected && box.width > 0 && box.height > 0 && !isCovered(element, box);
    place(shown ? { x: box.left, y: box.top, width: box.width, height: box.height } : null);
    frame = requestAnimationFrame(follow);
    timer = setTimeout(follow, 250);
  }

  function setActive(active: boolean) {
    stop();
    sent = '';
    if (active) {
      frame = requestAnimationFrame(follow);
      timer = setTimeout(follow, 250);
    } else place(null);
  }

  return {
    element,
    setActive,
    load(url: string) {
      void tauriBrowser.navigate(url);
      setActive(true);
    },
    close() {
      setActive(false);
      void tauriBrowser.close();
    },
  };
}
