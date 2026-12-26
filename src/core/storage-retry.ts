/**
 * Wait before retrying a storage write. With `waitForVisible`, a hidden document waits for the next
 * visibility change instead of a timer.
 */
export function waitForStorageRetry(
  delay: number,
  { waitForVisible = false }: { waitForVisible?: boolean } = {},
): Promise<void> {
  const doc: Document | undefined = globalThis.document;
  return new Promise<void>(resolve => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    function finish(): void {
      if (timer !== null) clearTimeout(timer);
      doc?.removeEventListener('visibilitychange', onVisibility);
      resolve();
    }
    function onVisibility(): void {
      if (!doc?.hidden) finish();
    }
    timer = waitForVisible && doc?.hidden ? null : setTimeout(finish, delay);
    doc?.addEventListener('visibilitychange', onVisibility);
  });
}
