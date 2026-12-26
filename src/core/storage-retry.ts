import { classifyStorageError } from './store/sqlite.js';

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

export function storageErrorCode(error: unknown): string | undefined {
  return (classifyStorageError(error) as { code?: string } | null)?.code;
}

export function createSaveRetries(notify: () => void) {
  const failed = new Map<() => Promise<void>, string>();
  let retrying = false;
  return {
    fail(retry: () => Promise<void>, error: unknown) {
      failed.set(retry, storageErrorCode(error) ?? '');
      notify();
    },
    clear(retry: () => Promise<void>) {
      if (failed.delete(retry)) notify();
    },
    status() {
      return { pending: failed.size > 0, full: [...failed.values()].includes('EDBFULL'), retrying };
    },
    async retry() {
      if (retrying) return;
      retrying = true;
      notify();
      try {
        for (const retry of [...failed.keys()]) {
          if (!failed.has(retry)) continue;
          try { await retry(); failed.delete(retry); }
          catch (error) { failed.set(retry, storageErrorCode(error) ?? ''); }
        }
      } finally {
        retrying = false;
        notify();
      }
    },
  };
}
