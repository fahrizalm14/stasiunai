export function waitForStorageRetry(delay, { waitForVisible = false } = {}) {
  const document = globalThis.document;
  return /** @type {Promise<void>} */ (new Promise(resolve => {
    function finish() {
      clearTimeout(timer);
      document?.removeEventListener('visibilitychange', onVisibility);
      resolve();
    }
    function onVisibility() {
      if (!document.hidden) finish();
    }
    const timer = waitForVisible && document?.hidden ? null : setTimeout(finish, delay);
    document?.addEventListener('visibilitychange', onVisibility);
  }));
}
