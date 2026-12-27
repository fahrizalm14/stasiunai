import { createUiButton } from './primitives.js';
// Draggable, resizable non-modal floating window built on native <dialog> without showModal().
// Keeps chat and composer behind it fully interactive while allowing dragging and keyboard repositioning.

import { onLocaleChange, t } from '../core/i18n/index.js';
import { createIcon } from './icons.js';

export const BOUNDS_STORAGE_KEY = 'stasiunai:editor-bounds';
export const MIN_WINDOW_WIDTH = 480;
export const MIN_WINDOW_HEIGHT = 320;
const KEYBOARD_MOVE_STEP = 24;
const KEEP_VISIBLE_X = 140;
const KEEP_VISIBLE_Y = 48;
const MAXIMIZED_INSET = 12;
const CASCADE_STEP = 32;
/** Same height as --titlebar-height in styles/tokens.css. */
const TITLEBAR_HEIGHT = 36;

function hasClass(el: Element | null, name: string) {
  return String(el?.className || '').split(/\s+/).includes(name);
}

function readStorage(key: string) {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeStorage(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch {
    // Ignore storage errors in restricted frames.
  }
}

function viewportSize() {
  return {
    vw: typeof window.innerWidth === 'number' && window.innerWidth > 0 ? window.innerWidth : 1280,
    vh: typeof window.innerHeight === 'number' && window.innerHeight > 0 ? window.innerHeight : 800,
  };
}

/** Strip kept free for the native window buttons and the app's top bar; browsers have no such buttons. */
function titlebarInset() {
  const platform = document.documentElement?.dataset?.platform;
  return platform === 'tauri' || platform === 'desktop' ? TITLEBAR_HEIGHT : 0;
}

/** Clamp floating window geometry so the header and drag controls stay reachable in the viewport. */
export function clampBounds(bounds: { left: number, top: number, width: number, height: number }, vw: number, vh: number, topInset = titlebarInset()) {
  const maxW = Math.max(280, vw - 16);
  const maxH = Math.max(220, vh - 16 - topInset);
  const minW = Math.min(MIN_WINDOW_WIDTH, maxW);
  const minH = Math.min(MIN_WINDOW_HEIGHT, maxH);
  const width = Math.max(minW, Math.min(Math.round(bounds.width), maxW));
  const height = Math.max(minH, Math.min(Math.round(bounds.height), maxH));
  const minLeft = Math.min(0, -(width - Math.min(KEEP_VISIBLE_X, width)));
  const maxLeft = Math.max(0, vw - Math.min(KEEP_VISIBLE_X, width));
  const maxTop = Math.max(topInset, vh - Math.min(KEEP_VISIBLE_Y, height));
  const left = Math.max(minLeft, Math.min(Math.round(bounds.left), maxLeft));
  const top = Math.max(topInset, Math.min(Math.round(bounds.top), maxTop));
  return { left, top, width, height };
}

function defaultBounds(vw: number, vh: number, slot = 0) {
  const width = Math.min(820, Math.round(vw * 0.72));
  const height = Math.min(500, Math.round(vh * 0.62));
  const cappedHeight = Math.max(MIN_WINDOW_HEIGHT, Math.min(height, Math.max(MIN_WINDOW_HEIGHT, vh - 160)));
  return clampBounds({
    width,
    height: cappedHeight,
    // Each extra window starts a little lower and further left, so several stay visible together.
    left: Math.max(12, vw - Math.min(width, vw - 24) - 24 - slot * CASCADE_STEP),
    top: 48 + slot * CASCADE_STEP,
  }, vw, vh);
}

function loadSavedBounds(storageKey = BOUNDS_STORAGE_KEY, slot = 0) {
  const { vw, vh } = viewportSize();
  try {
    const raw: unknown = JSON.parse(readStorage(storageKey) || 'null');
    if (raw && typeof raw === 'object' && 'width' in raw && 'height' in raw && 'left' in raw && 'top' in raw && typeof raw.width === 'number' && typeof raw.height === 'number'
      && typeof raw.left === 'number' && typeof raw.top === 'number') {
      return { bounds: clampBounds({ width: raw.width, height: raw.height, left: raw.left, top: raw.top }, vw, vh), maximized: 'maximized' in raw && Boolean(raw.maximized) };
    }
  } catch {
    // Fall back to default bounds.
  }
  return { bounds: defaultBounds(vw, vh, slot), maximized: false };
}

function headerButton(icon: string, label: string, className = '') {
  const btn = createUiButton({ variant: 'custom' });
  btn.className = `editor-win-btn ${className}`.trim();
  btn.title = label;
  btn.setAttribute('aria-label', label);
  btn.appendChild(createIcon(icon, { size: 14 }));
  return btn;
}

/** Create a floating non-modal window mounted inside host. */
export function createFloatingWindow(host: HTMLElement, opts: { titleId?: string, slot?: number, storageKey?: string, onResize?: () => void, onClose?: () => void,
  onBeforeClose?: () => boolean | void } = {}) {
  const doc = host.ownerDocument ?? document;
  const titleId = opts.titleId || 'code-editor-title';

  const dialog = doc.createElement('dialog');
  dialog.className = 'code-editor-window';
  dialog.setAttribute('aria-labelledby', titleId);
  // Opt out of the Claude host's comment composer, which would otherwise pop up over selected text.
  dialog.setAttribute('data-uncommentable', '');
  dialog.hidden = true;

  const header = doc.createElement('div');
  header.className = 'editor-win-header';

  const dragHandle = createUiButton({ variant: 'custom', ownerDocument: doc, className: 'editor-drag-handle' });
  dragHandle.setAttribute('aria-label', t('editor.drag_handle_aria'));
  dragHandle.title = t('editor.drag_handle_aria');
  dragHandle.appendChild(createIcon('code', { size: 14 }));

  const titleEl = doc.createElement('h2');
  titleEl.id = titleId;
  titleEl.className = 'editor-win-title';
  titleEl.textContent = t('editor.title');

  const spacer = doc.createElement('div');
  spacer.className = 'editor-win-spacer';

  const controls = doc.createElement('div');
  controls.className = 'editor-win-controls';

  const toggleExplorerBtn = headerButton('panel-left', t('editor.toggle_explorer'), 'editor-explorer-toggle');
  const maxBtn = headerButton('maximize', t('editor.maximize'), 'editor-maximize-btn');
  const closeBtn = headerButton('x', t('editor.close'), 'editor-close-btn');
  controls.append(toggleExplorerBtn, maxBtn, closeBtn);

  header.append(dragHandle, titleEl, spacer, controls);

  const liveRegion = doc.createElement('div');
  liveRegion.className = 'visually-hidden';
  liveRegion.setAttribute('aria-live', 'polite');

  const body = doc.createElement('div');
  body.className = 'editor-win-body';

  dialog.append(header, body, liveRegion);

  const edges: Array<'e'|'s'|'w'|'se'|'sw'> = ['e', 's', 'w', 'se', 'sw'];
  const resizeHandles = edges.map(edge => {
    const handle = doc.createElement('div');
    handle.className = `editor-resize-handle is-${edge}`;
    handle.dataset.edge = edge;
    handle.setAttribute('aria-hidden', 'true');
    dialog.appendChild(handle);
    return handle;
  });

  host.appendChild(dialog);

  const storageKey = opts.storageKey || BOUNDS_STORAGE_KEY;
  const initial = loadSavedBounds(storageKey, opts.slot ?? 0);
  let bounds = initial.bounds;
  let maximized = initial.maximized;
  let isOpenState = false;
  let announceTimer: ReturnType<typeof setTimeout> | null = null;

  function persist() {
    writeStorage(storageKey, JSON.stringify({ ...bounds, maximized }));
  }

  function announceMove(text: string) {
    liveRegion.textContent = text;
    if (announceTimer) clearTimeout(announceTimer);
    announceTimer = setTimeout(() => { liveRegion.textContent = ''; }, 900);
  }

  function updateMaximizeButton() {
    const label = t(maximized ? 'editor.restore' : 'editor.maximize');
    maxBtn.title = label;
    maxBtn.setAttribute('aria-label', label);
    maxBtn.replaceChildren(createIcon(maximized ? 'minimize' : 'maximize', { size: 14 }));
    dialog.classList.toggle('is-maximized', maximized);
    for (const handle of resizeHandles) handle.hidden = maximized;
  }

  function applyGeometry(next = bounds) {
    const { vw, vh } = viewportSize();
    if (maximized) {
      const w = Math.max(280, vw - MAXIMIZED_INSET * 2);
      const top = titlebarInset() || MAXIMIZED_INSET;
      const h = Math.max(220, vh - top - MAXIMIZED_INSET);
      dialog.style.left = `${MAXIMIZED_INSET}px`;
      dialog.style.top = `${top}px`;
      dialog.style.width = `${w}px`;
      dialog.style.height = `${h}px`;
    } else {
      bounds = clampBounds(next, vw, vh);
      dialog.style.left = `${bounds.left}px`;
      dialog.style.top = `${bounds.top}px`;
      dialog.style.width = `${bounds.width}px`;
      dialog.style.height = `${bounds.height}px`;
    }
    opts.onResize?.();
  }

  function setMaximized(next: boolean, save = true) {
    maximized = Boolean(next);
    updateMaximizeButton();
    applyGeometry(bounds);
    if (save) persist();
  }

  maxBtn.addEventListener('click', () => setMaximized(!maximized));
  header.addEventListener('dblclick', event => {
    if (typeof (event.target as Element | null)?.closest === 'function' && (event.target as Element).closest('button')) return;
    setMaximized(!maximized);
  });

  // Dragging (header or dedicated handle) using Pointer Events with capture and safe cleanup.
  let dragActive = false;
  let dragPointerId: number | null = null;
  let dragStartX = 0;
  let dragStartY = 0;
  let dragOriginLeft = 0;
  let dragOriginTop = 0;
  let pendingBounds: ReturnType<typeof clampBounds> | null = null;
  let moveFrame = 0;

  function flushPendingBounds() {
    moveFrame = 0;
    if (!pendingBounds) return;
    const next = pendingBounds;
    pendingBounds = null;
    applyGeometry(next);
  }

  function scheduleBounds(next: ReturnType<typeof clampBounds>) {
    pendingBounds = next;
    if (typeof window.requestAnimationFrame !== 'function') flushPendingBounds();
    else if (!moveFrame) moveFrame = window.requestAnimationFrame(flushPendingBounds);
  }

  function endDrag() {
    if (!dragActive) return;
    flushPendingBounds();
    dragActive = false;
    header.classList.remove('is-dragging');
    dragHandle.classList.remove('is-dragging');
    if (dragPointerId !== null && typeof header.releasePointerCapture === 'function') {
      try { header.releasePointerCapture(dragPointerId); } catch { /* Already released. */ }
    }
    dragPointerId = null;
    persist();
  }

  header.addEventListener('pointerdown', event => {
    if (maximized || (event.button && event.button !== 0)) return;
    const control = typeof (event.target as Element | null)?.closest === 'function'
      ? (event.target as Element).closest('button, input, select, textarea, a')
      : null;
    if (control && control !== dragHandle) return;
    event.preventDefault();
    dragActive = true;
    dragPointerId = event.pointerId ?? null;
    dragStartX = event.clientX ?? 0;
    dragStartY = event.clientY ?? 0;
    dragOriginLeft = bounds.left;
    dragOriginTop = bounds.top;
    if (dragPointerId !== null && typeof header.setPointerCapture === 'function') {
      try { header.setPointerCapture(dragPointerId); } catch { /* Ignore synthetic errors. */ }
    }
    header.classList.add('is-dragging');
    dragHandle.classList.add('is-dragging');
  });

  header.addEventListener('pointermove', event => {
    if (!dragActive) return;
    if (event.buttons === 0) { endDrag(); return; }
    const dx = (event.clientX ?? 0) - dragStartX;
    const dy = (event.clientY ?? 0) - dragStartY;
    scheduleBounds({ ...bounds, left: dragOriginLeft + dx, top: dragOriginTop + dy });
  });

  header.addEventListener('pointerup', endDrag);
  header.addEventListener('pointercancel', endDrag);
  header.addEventListener('lostpointercapture', endDrag);

  dragHandle.addEventListener('keydown', event => {
    if (maximized) return;
    const deltas: Record<string, [number, number, string]> = {
      ArrowLeft: [-KEYBOARD_MOVE_STEP, 0, t('editor.moved_left')],
      ArrowRight: [KEYBOARD_MOVE_STEP, 0, t('editor.moved_right')],
      ArrowUp: [0, -KEYBOARD_MOVE_STEP, t('editor.moved_up')],
      ArrowDown: [0, KEYBOARD_MOVE_STEP, t('editor.moved_down')],
    };
    const delta = deltas[event.key];
    if (!delta) return;
    event.preventDefault();
    applyGeometry({ ...bounds, left: bounds.left + delta[0], top: bounds.top + delta[1] });
    persist();
    announceMove(delta[2]);
  });

  // Resizing via edge and corner handles.
  let resizeEdge = '';
  let resizePointerId: number | null = null;
  let resizeStartX = 0;
  let resizeStartY = 0;
  let resizeOrigin = bounds;
  let activeResizeEl: HTMLElement | null = null;

  function endResize() {
    if (!resizeEdge) return;
    flushPendingBounds();
    if (activeResizeEl && resizePointerId !== null && typeof activeResizeEl.releasePointerCapture === 'function') {
      try { activeResizeEl.releasePointerCapture(resizePointerId); } catch { /* Already released. */ }
    }
    resizeEdge = '';
    resizePointerId = null;
    activeResizeEl = null;
    dialog.classList.remove('is-resizing');
    persist();
  }

  for (const handle of resizeHandles) {
    handle.addEventListener('pointerdown', event => {
      if (maximized || (event.button && event.button !== 0)) return;
      event.preventDefault();
      event.stopPropagation();
      resizeEdge = handle.dataset.edge || '';
      resizePointerId = event.pointerId ?? null;
      resizeStartX = event.clientX ?? 0;
      resizeStartY = event.clientY ?? 0;
      resizeOrigin = { ...bounds };
      activeResizeEl = handle;
      if (resizePointerId !== null && typeof handle.setPointerCapture === 'function') {
        try { handle.setPointerCapture(resizePointerId); } catch { /* Ignore synthetic errors. */ }
      }
      dialog.classList.add('is-resizing');
    });

    handle.addEventListener('pointermove', event => {
      if (!resizeEdge || handle !== activeResizeEl) return;
      if (event.buttons === 0) { endResize(); return; }
      const dx = (event.clientX ?? 0) - resizeStartX;
      const dy = (event.clientY ?? 0) - resizeStartY;
      const next = { ...resizeOrigin };
      if (resizeEdge.includes('e')) next.width = resizeOrigin.width + dx;
      if (resizeEdge.includes('s')) next.height = resizeOrigin.height + dy;
      if (resizeEdge.includes('w')) {
        const clampedW = Math.max(MIN_WINDOW_WIDTH, resizeOrigin.width - dx);
        next.left = resizeOrigin.left + (resizeOrigin.width - clampedW);
        next.width = clampedW;
      }
      scheduleBounds(next);
    });

    handle.addEventListener('pointerup', endResize);
    handle.addEventListener('pointercancel', endResize);
    handle.addEventListener('lostpointercapture', endResize);
  }

  const onWindowPointerUp = () => { endDrag(); endResize(); };
  const onWindowBlur = () => { endDrag(); endResize(); };
  const onWindowResize = () => {
    if (isOpenState || hasClass(dialog, 'is-maximized')) applyGeometry(bounds);
  };
  window.addEventListener('pointerup', onWindowPointerUp);
  window.addEventListener('blur', onWindowBlur);
  window.addEventListener('resize', onWindowResize);

  function open() {
    if (isOpenState) return;
    isOpenState = true;
    dialog.hidden = false;
    updateMaximizeButton();
    applyGeometry(bounds);
    if (typeof dialog.show === 'function') {
      if (!dialog.open) dialog.show();
    } else {
      dialog.open = true;
    }
  }

  function close(options: { force?: boolean } = {}) {
    if (!isOpenState) return;
    if (!options.force && opts.onBeforeClose?.() === false) return;
    isOpenState = false;
    dialog.hidden = true;
    if (dialog.open) {
      if (typeof dialog.close === 'function') dialog.close();
      else dialog.open = false;
    }
    opts.onClose?.();
  }

  closeBtn.addEventListener('click', () => close());

  const offLocale = onLocaleChange(() => {
    dragHandle.setAttribute('aria-label', t('editor.drag_handle_aria'));
    dragHandle.title = t('editor.drag_handle_aria');
    toggleExplorerBtn.setAttribute('aria-label', t('editor.toggle_explorer'));
    toggleExplorerBtn.title = t('editor.toggle_explorer');
    closeBtn.setAttribute('aria-label', t('editor.close'));
    closeBtn.title = t('editor.close');
    updateMaximizeButton();
  });

  updateMaximizeButton();
  applyGeometry(bounds);

  return {
    el: dialog,
    header,
    body,
    dragHandle,
    toggleExplorerBtn,
    open,
    close,
    isOpen: () => isOpenState,
    setMaximized,
    isMaximized: () => maximized,
    getBounds: () => ({ ...bounds }),
    setTitle(text: string) {
      titleEl.textContent = text;
      titleEl.title = text;
    },
    destroy() {
      offLocale();
      window.removeEventListener('pointerup', onWindowPointerUp);
      window.removeEventListener('blur', onWindowBlur);
      window.removeEventListener('resize', onWindowResize);
      if (announceTimer) clearTimeout(announceTimer);
      dialog.remove();
    },
  };
}
