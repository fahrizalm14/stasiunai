// Resizable and collapsible sidebar controller with pointer capture, keyboard support, and localStorage persistence.

import { glideColumns } from './motion.js';

export const DEFAULT_SIDEBAR_WIDTH = 260;
export const MIN_SIDEBAR_WIDTH = 220;
export const MAX_SIDEBAR_WIDTH = 480;
export const KEYBOARD_STEP = 16;

const WIDTH_STORAGE_KEY = 'stasiunai:sidebar-width';
const COLLAPSED_STORAGE_KEY = 'stasiunai:sidebar-collapsed';
const MIN_CHAT_WIDTH = 480;

function readStorage(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeStorage(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    // Ignore storage errors in restricted frames.
  }
}

function setStyleVar(element: HTMLElement, name: string, value: string): void {
  if (typeof element.style.setProperty === 'function') {
    element.style.setProperty(name, value);
  } else {
    (element.style as unknown as Record<string, string>)[name] = value;
  }
}

function getStyleVar(element: HTMLElement, name: string): string {
  const style = element.style as (CSSStyleDeclaration & Record<string, unknown>) | undefined;
  if (!style) return '';
  if (typeof style.getPropertyValue === 'function') {
    return style.getPropertyValue(name);
  }
  const value = style[name];
  return typeof value === 'string' ? value : '';
}

/**
 * Clamp sidebar width between 220px and min(480px, 50% of viewport).
 */
export function clampSidebarWidth(width: number, viewportWidth = window.innerWidth || 1280): number {
  const halfViewport = Math.floor(viewportWidth * 0.5);
  const max = Math.max(MIN_SIDEBAR_WIDTH, Math.min(MAX_SIDEBAR_WIDTH, halfViewport));
  return Math.max(MIN_SIDEBAR_WIDTH, Math.min(Math.round(width), max));
}

export interface SidebarResizeOptions {
  shell: HTMLElement;
  toggleBtn?: HTMLButtonElement | null;
  topbarToggleBtn?: HTMLButtonElement | null;
}

/**
 * Attach sidebar width resizing and collapse state to the app shell.
 */
export function createSidebarResize({ shell, toggleBtn, topbarToggleBtn }: SidebarResizeOptions) {
  const resizer = document.createElement('div');
  resizer.className = 'sidebar-resizer';
  resizer.tabIndex = 0;
  resizer.setAttribute('role', 'separator');
  resizer.setAttribute('aria-orientation', 'vertical');
  resizer.setAttribute('aria-label', 'Ubah lebar sidebar');
  resizer.setAttribute('aria-valuemin', String(MIN_SIDEBAR_WIDTH));
  resizer.setAttribute('aria-valuemax', String(MAX_SIDEBAR_WIDTH));

  const savedWidth = Number(readStorage(WIDTH_STORAGE_KEY));
  let width = Number.isFinite(savedWidth) && savedWidth >= MIN_SIDEBAR_WIDTH
    ? clampSidebarWidth(savedWidth)
    : DEFAULT_SIDEBAR_WIDTH;
  const narrow = typeof window.matchMedia === 'function' && window.matchMedia('(max-width: 760px)').matches;
  let collapsed = narrow || readStorage(COLLAPSED_STORAGE_KEY) === '1';

  function applyWidth(next: number, persist = false): void {
    width = clampSidebarWidth(next);
    setStyleVar(shell, '--sidebar-width', `${width}px`);
    resizer.setAttribute('aria-valuenow', String(width));
    if (persist) writeStorage(WIDTH_STORAGE_KEY, String(width));
  }

  function applyCollapsed(next: boolean, persist = false): void {
    collapsed = Boolean(next);
    const base = shell.className.split(/\s+/).filter((c) => c && c !== 'is-sidebar-collapsed');
    if (collapsed) base.push('is-sidebar-collapsed');
    shell.className = base.join(' ');

    for (const button of [toggleBtn, topbarToggleBtn]) {
      if (!button) continue;
      const label = collapsed ? 'Tampilkan sidebar' : 'Sembunyikan sidebar';
      button.setAttribute('aria-label', label);
      button.setAttribute('aria-expanded', String(!collapsed));
      button.title = `${label} (⌘B)`;
    }
    // Drawer toggles on narrow screens are temporary; only wide-layout choices are remembered.
    if (persist && !(window.innerWidth <= 760)) writeStorage(COLLAPSED_STORAGE_KEY, collapsed ? '1' : '0');
  }

  let dragging = false;
  let startX = 0;
  let startWidth = width;
  let pointerId: number | null = null;

  function setDragClasses(active: boolean): void {
    const rClasses = resizer.className.split(/\s+/).filter((c) => c && c !== 'is-dragging');
    if (active) rClasses.push('is-dragging');
    resizer.className = rClasses.join(' ');

    const sClasses = shell.className.split(/\s+/).filter((c) => c && c !== 'is-resizing-sidebar');
    if (active) sClasses.push('is-resizing-sidebar');
    shell.className = sClasses.join(' ');
  }

  function endDrag(): void {
    if (!dragging) return;
    flushMove();
    dragging = false;
    pendingX = null;
    if (pointerId !== null && typeof resizer.releasePointerCapture === 'function') {
      try {
        resizer.releasePointerCapture(pointerId);
      } catch {
        // Ignore if capture was already released.
      }
    }
    pointerId = null;
    setDragClasses(false);
    writeStorage(WIDTH_STORAGE_KEY, String(width));
  }

  resizer.addEventListener('pointerdown', (event) => {
    if (event.button && event.button !== 0) return;
    event.preventDefault();
    dragging = true;
    startX = event.clientX ?? 0;
    startWidth = width;
    pointerId = event.pointerId ?? null;
    if (pointerId !== null && typeof resizer.setPointerCapture === 'function') {
      try {
        resizer.setPointerCapture(pointerId);
      } catch {
        // Ignore capture errors in synthetic tests.
      }
    }
    setDragClasses(true);
  });

  // Coalesce moves into one layout per frame; a release missed over an iframe or
  // outside the window (buttons === 0, lost capture, blur) still ends the drag.
  let pendingX: number | null = null;
  let frame = 0;
  function flushMove(): void {
    frame = 0;
    if (!dragging || pendingX === null) return;
    const delta = pendingX - startX;
    applyWidth(startWidth + delta, false);
  }

  resizer.addEventListener('pointermove', (event) => {
    if (!dragging) return;
    if (event.buttons === 0) {
      endDrag();
      return;
    }
    pendingX = event.clientX ?? 0;
    if (typeof requestAnimationFrame !== 'function') flushMove();
    else if (!frame) frame = requestAnimationFrame(flushMove);
  });

  resizer.addEventListener('pointerup', endDrag);
  resizer.addEventListener('pointercancel', endDrag);
  resizer.addEventListener('lostpointercapture', endDrag);
  window.addEventListener('pointerup', endDrag);
  window.addEventListener('blur', endDrag);

  resizer.addEventListener('dblclick', () => {
    applyWidth(DEFAULT_SIDEBAR_WIDTH, true);
  });

  resizer.addEventListener('keydown', (event) => {
    if (event.key === 'ArrowLeft') {
      event.preventDefault();
      applyWidth(width - KEYBOARD_STEP, true);
    } else if (event.key === 'ArrowRight') {
      event.preventDefault();
      applyWidth(width + KEYBOARD_STEP, true);
    } else if (event.key === 'Home') {
      event.preventDefault();
      applyWidth(MIN_SIDEBAR_WIDTH, true);
    } else if (event.key === 'End') {
      event.preventDefault();
      applyWidth(MAX_SIDEBAR_WIDTH, true);
    }
  });

  // Both sidebars may stay open. Only when the chat column would drop below
  // MIN_CHAT_WIDTH with the right panel open does the left sidebar become an icon rail.
  function updateRail(): void {
    if (dragging) return;
    const classes = shell.className.split(/\s+/).filter(Boolean);
    const panelOpen = classes.includes('is-panel-open');
    const panelWidth = parseFloat(getStyleVar(shell, '--panel-width')) || 260;
    const viewport = typeof window.innerWidth === 'number' ? window.innerWidth : Infinity;
    const rail = viewport > 760 && panelOpen && !collapsed && viewport - width - panelWidth - 2 < MIN_CHAT_WIDTH;
    if (rail === classes.includes('is-sidebar-rail')) return;
    const next = classes.filter((c) => c !== 'is-sidebar-rail');
    if (rail) next.push('is-sidebar-rail');
    shell.className = next.join(' ');
  }

  window.addEventListener('resize', () => {
    const clamped = clampSidebarWidth(width);
    if (clamped !== width) applyWidth(clamped, false);
    updateRail();
  });
  if (typeof MutationObserver === 'function') {
    new MutationObserver(updateRail).observe(shell, { attributes: true, attributeFilter: ['class', 'style'] });
  }

  applyWidth(width, false);
  applyCollapsed(collapsed, false);

  return {
    resizer,
    getWidth: () => width,
    setWidth: (next: number) => applyWidth(next, true),
    isCollapsed: () => collapsed,
    toggleCollapsed(next = !collapsed): void {
      if (Boolean(next) !== collapsed) glideColumns(shell, () => applyCollapsed(next, true));
    },
  };
}
