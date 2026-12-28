// Glides a scroller to its bottom while the content below keeps growing. A critically damped
// spring carries its speed from one target to the next, so rapid updates read as one movement.

import { motionAllowed } from './motion.js';

/** Spring stiffness per second: about a third of a second to settle. */
const STIFFNESS = 14;
/** Distance the calm glide handles; further behind (a table or code block growing fast) it hurries. */
const CALM_GAP = 90;
const MAX_STIFFNESS = 28;
/** Longest step the spring takes at once, so a busy frame does not turn into a leap. */
const MAX_FRAME_SECONDS = 1 / 30;
const SCROLL_UP_KEYS = new Set(['ArrowUp', 'PageUp', 'Home']);

/** A wheel move up. A sideways swipe over a wide table or code block carries vertical noise that does not count. */
export function wheelsUp(event: WheelEvent): boolean {
  return event.deltaY < 0 && !(Math.abs(event.deltaX) > Math.abs(event.deltaY));
}

export interface ScrollChase {
  active(): boolean;
  stop(): void;
  /** Head for the bottom, wherever it is by the time the glide gets there. */
  start(): void;
}

/**
 * @param el Scroller to glide.
 * @param setTop Writes the scroll position.
 */
export function createScrollChase(
  el: HTMLElement,
  setTop: (top: number) => void = top => { el.scrollTop = top; },
): ScrollChase {
  let frame: number | undefined;
  let speed = 0;
  let position = 0;
  let written = 0;
  let before: number | undefined;

  const bottom = () => el.scrollHeight - el.clientHeight;

  function write(top: number): void {
    setTop(top);
    written = el.scrollTop;
  }

  function stop(): void {
    if (frame !== undefined) cancelAnimationFrame(frame);
    frame = undefined;
    speed = 0;
  }

  function advance(now: number): void {
    const seconds = Math.min(MAX_FRAME_SECONDS, Math.max(0, now - (before ?? now - 16)) / 1000);
    before = now;
    // The browser may have moved the content itself (clamping, scroll anchoring).
    if (Math.abs(el.scrollTop - written) > 1) position = el.scrollTop;
    const target = bottom();
    const gap = position - target;
    const behind = Math.max(0.5, -gap);
    // Never softer than the current speed needs to come to rest at the bottom instead of hitting it.
    const stiffness = Math.max(STIFFNESS, Math.min(MAX_STIFFNESS, STIFFNESS * behind / CALM_GAP), speed / behind);
    const pull = speed + stiffness * gap;
    const decay = Math.exp(-stiffness * seconds);
    speed = (speed - stiffness * pull * seconds) * decay;
    position = Math.min(target, target + (gap + pull * seconds) * decay);
    if (target - position < 0.5) {
      write(target);
      stop();
      return;
    }
    write(position);
    frame = requestAnimationFrame(advance);
  }

  // The reader always wins: any move up, press or touch takes over at once.
  el.addEventListener('wheel', (event: WheelEvent) => { if (wheelsUp(event)) stop(); }, { passive: true });
  el.addEventListener('keydown', (event: KeyboardEvent) => { if (SCROLL_UP_KEYS.has(event.key)) stop(); });
  for (const type of ['touchstart', 'pointerdown']) el.addEventListener(type, stop, { passive: true });

  return {
    active: () => frame !== undefined,
    stop,
    start() {
      if (!motionAllowed()) {
        stop();
        write(el.scrollHeight);
        return;
      }
      if (frame !== undefined) return;
      position = written = el.scrollTop;
      // Far away, only the last screen is worth showing.
      if (bottom() - position > 2 * el.clientHeight) {
        position = bottom() - el.clientHeight;
        write(position);
      }
      before = undefined;
      frame = requestAnimationFrame(advance);
    },
  };
}
