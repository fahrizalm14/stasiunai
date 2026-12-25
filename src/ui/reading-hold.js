// Tells the chat when not to follow new content to the bottom: while the reader opens something
// to read, or has text selected. Focus alone does not count; it stays on whatever was clicked last.

import { motionTiming } from './motion.js';

/** Time for a fold to reach its full height, so the position is judged on the final layout. */
const SETTLE_MS = 100;

/** @param {HTMLElement} scroller */
export function createReadingHold(scroller) {
  let until = 0;
  const start = () => { until = performance.now() + motionTiming('--dur-move').duration + SETTLE_MS; };

  // Capture: the fold still has its old state here.
  scroller.addEventListener('click', event => {
    const summary = /** @type {any} */ (event.target)?.closest?.('summary');
    const fold = summary?.parentElement;
    if (!fold || fold.open || summary.getAttribute('aria-disabled') === 'true') return;
    // The block of the running turn is opened to watch the work, so the chat keeps following it.
    if (fold.classList.contains('work-block') && fold.dataset.state === 'running') return;
    start();
  }, { capture: true });

  return {
    start,
    /** The reader went back to the newest content. */
    release() { until = 0; },
    active() {
      if (performance.now() < until) return true;
      const selection = document.getSelection?.();
      return Boolean(selection && !selection.isCollapsed && scroller.contains(selection.anchorNode));
    },
  };
}
