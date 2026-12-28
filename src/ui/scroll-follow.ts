// Two things that keep a chat glued to its bottom while short, changing answers stream in:
// telling the reader's scrolling from the browser's own, and absorbing brief losses of height.

import { motionAllowed, motionTiming } from './motion.js';
import { wheelsUp } from './scroll-chase.js';

const SCROLL_UP_KEYS = new Set(['ArrowUp', 'PageUp', 'Home']);
/** How long after a wheel, touch or key a move up still belongs to it, momentum included. */
const INPUT_MS = 300;
/** Most height kept free below the text: about three lines, so a large fold leaves no hole. */
const MAX_ROOM = 96;

export interface ReaderScroll {
  /** Remember the current size, as of a layout the chat has already answered. */
  measure(): void;
  /** Whether the size changed since then without the reader scrolling up: clamping or scroll anchoring. */
  movedByLayout(): boolean;
}

/** @param el The chat scroller. */
export function createReaderScroll(el: HTMLElement): ReaderScroll {
  let scrollHeight = 0;
  let clientHeight = 0;
  let inputAt = -Infinity;
  const note = () => { inputAt = performance.now(); };
  el.addEventListener('wheel', (event: WheelEvent) => { if (wheelsUp(event)) note(); }, { passive: true });
  el.addEventListener('keydown', (event: KeyboardEvent) => { if (SCROLL_UP_KEYS.has(event.key)) note(); });
  el.addEventListener('touchmove', note, { passive: true });

  return {
    measure() {
      scrollHeight = el.scrollHeight;
      clientHeight = el.clientHeight;
    },
    // Dragging the scrollbar sends no input event: it shows as a move without a change of size.
    movedByLayout: () => clientHeight > 0 && performance.now() - inputAt > INPUT_MS
      && (el.scrollHeight !== scrollHeight || el.clientHeight !== clientHeight),
  };
}

export interface ScrollRoom {
  /** Apply a content change; height it takes away stays as free room below the text. */
  keep(change: () => void): void;
  /** Let new content use up the room. Call when the content changed size by itself. */
  settle(): void;
  /** Give the room back, eased unless `now`. */
  release(now?: boolean): void;
}

/**
 * While an agent works, its short remarks appear and then fold into the Work Block, so the content
 * shrinks and grows again within moments. Free room below the text takes up that difference.
 * @param inner Content box inside the scroller, without vertical padding of its own.
 */
export function createScrollRoom(inner: HTMLElement): ScrollRoom {
  let room = 0;
  /** Content height plus room as last settled. */
  let total = 0;

  const height = () => (inner.offsetHeight || 0) - room;

  function set(value: number): void {
    if (value === room) return;
    room = value;
    inner.style.paddingBottom = value ? `${value}px` : '';
  }

  function settle(): void {
    const content = height();
    set(Math.min(MAX_ROOM, Math.max(0, total - content)));
    total = content + room;
  }

  function release(now = false): void {
    const from = room;
    // Measured first: a layout between dropping the room and easing it would clamp the view at once.
    total = height();
    set(0);
    if (now || !from || typeof inner.animate !== 'function' || !motionAllowed()) return;
    inner.animate([{ paddingBottom: `${from}px` }, { paddingBottom: '0px' }], motionTiming('--dur-move'));
  }

  return {
    keep(change) {
      total = height() + room;
      // Reserved up front: a layout forced halfway through must not clamp the scroll position.
      set(room + MAX_ROOM);
      try { change(); } finally { settle(); }
    },
    settle,
    release,
  };
}
