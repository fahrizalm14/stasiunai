/**
 * Create a simple trailing debouncer for search input.
 * @template {(...args: any[]) => any} T
 * @param {T} fn
 * @param {number} [delayMs]
 */
export function createDebouncer(fn, delayMs = 250) {
  /** @type {ReturnType<typeof setTimeout> | null} */
  let timer = null;
  /** @type {Parameters<T> | null} */
  let lastArgs = null;

  function run(...args) {
    lastArgs = /** @type {Parameters<T>} */ (args);
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      const callArgs = lastArgs;
      lastArgs = null;
      if (callArgs) fn(...callArgs);
    }, delayMs);
  }

  function cancel() {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    lastArgs = null;
  }

  return { run, cancel };
}
