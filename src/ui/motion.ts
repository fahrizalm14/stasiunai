// Shared movement helpers. Durations and easing come from the motion tokens in styles/tokens.css.
// Every helper applies the change at once when motion is reduced or the engine cannot animate,
// and picks up from the current on-screen position when it interrupts an earlier run.

/** @type {WeakMap<Element, Animation>} */
const running = new WeakMap();

export function motionAllowed() {
  return Boolean(globalThis.matchMedia?.('(prefers-reduced-motion: no-preference)').matches);
}

/** @param {string} name Duration token, e.g. `--dur-move`. */
export function motionTiming(name) {
  const style = globalThis.getComputedStyle?.(document.documentElement);
  const value = style?.getPropertyValue(name).trim() ?? '';
  const duration = value.endsWith('ms') ? parseFloat(value) : parseFloat(value) * 1000;
  return { duration: duration || 0, easing: style?.getPropertyValue('--ease-out').trim() || 'ease-out' };
}

/** @param {Element} el @param {Keyframe[]} frames */
function play(el, frames, onEnd = () => {}) {
  const animation = el.animate(frames, motionTiming('--dur-move'));
  running.set(el, animation);
  const settle = () => {
    if (running.get(el) !== animation) return;
    running.delete(el);
    onEnd();
  };
  animation.onfinish = settle;
  animation.oncancel = settle;
}

/** @param {Element} el */
function stop(el) {
  const animation = running.get(el);
  running.delete(el);
  animation?.cancel();
}

/**
 * Change a bottom-anchored box and ease its height to the new value. The box carries
 * `is-resizing-height` meanwhile, so its lower content stays put while the upper part is revealed.
 * @param {HTMLElement | null | undefined} el
 * @param {() => void} change
 */
export function easeHeight(el, change) {
  if (!el?.isConnected || typeof el.animate !== 'function' || !motionAllowed()) {
    change();
    return;
  }
  const from = el.getBoundingClientRect().height;
  stop(el);
  change();
  const to = el.getBoundingClientRect().height;
  if (!from || !to || Math.abs(from - to) < 1) {
    el.classList.remove('is-resizing-height');
    return;
  }
  el.classList.add('is-resizing-height');
  play(el, [{ height: `${from}px` }, { height: `${to}px` }], () => el.classList.remove('is-resizing-height'));
}

/**
 * Let an element that layout has already moved travel there from its previous viewport position.
 * @param {HTMLElement} el
 * @param {number} top Viewport top before the change.
 */
export function glideFrom(el, top) {
  if (typeof el.animate !== 'function' || !motionAllowed()) return;
  stop(el);
  const y = top - el.getBoundingClientRect().top;
  if (Math.abs(y) >= 1) play(el, [{ transform: `translateY(${y}px)` }, { transform: 'none' }]);
}

let glideTimer;

/**
 * Open or close a side column. The grid takes its final widths at once, so text wraps and the terminal
 * resizes a single time; the column slides (styles/motion.css) and the chat glides over from its old place.
 * @param {HTMLElement} shell
 * @param {() => void} change
 */
export function glideColumns(shell, change) {
  if (!shell.isConnected || typeof shell.animate !== 'function' || !motionAllowed()) {
    change();
    return;
  }
  const parts = [...shell.querySelectorAll('.chat-topbar-title, .messages-inner, .composer-inner')];
  const before = parts.map(el => el.getBoundingClientRect());
  shell.dataset.motion = 'columns';
  change();
  // The icon rail is chosen by a mutation observer; measure after it has run.
  queueMicrotask(() => {
    parts.forEach((el, index) => {
      stop(el);
      const after = el.getBoundingClientRect();
      const x = before[index].left - after.left;
      if (!before[index].width || !after.width || Math.abs(x) < 1) return;
      play(el, [{ transform: `translateX(${x}px)` }, { transform: 'none' }]);
    });
  });
  clearTimeout(glideTimer);
  glideTimer = setTimeout(() => { delete shell.dataset.motion; }, motionTiming('--dur-move').duration + 60);
}

/**
 * Run a cleanup once a closing fold has finished shrinking, so its content is not pulled out mid-way.
 * Engines do not report transitions on `::details-content` to scripts, hence the timer.
 * @param {() => void} done
 */
export function afterFold(done) {
  const animated = motionAllowed() && globalThis.CSS?.supports?.('selector(::details-content)');
  if (animated) setTimeout(done, motionTiming('--dur-move').duration + 40);
  else done();
}
