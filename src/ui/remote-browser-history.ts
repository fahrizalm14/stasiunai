// Loads chat history from the Mac: ask it to open the chat, then poll until the snapshot arrives.
import type { RemoteConversationSnapshot } from '../core/remote/conversation-snapshot.js';

export interface HistoryFetchResult {
  snapshot?: RemoteConversationSnapshot;
  /** The host has not published this chat yet. */
  missing?: boolean;
  /** The session ended while fetching. */
  stopped?: boolean;
}

export interface HistoryLoaderOptions {
  fetch: (id: string) => Promise<HistoryFetchResult>;
  requestOpen: (id: string) => Promise<boolean>;
  isActive: (id: string) => boolean;
  /** Returns true once the snapshot carries the loaded history. */
  apply: (snapshot: RemoteConversationSnapshot) => boolean;
  fail: (id: string, message: string) => void;
  pollMs?: number;
  timeoutMs?: number;
}

const TIMEOUT_MESSAGE = 'Mac belum mengirim riwayat. Pastikan aplikasi StasiunAI di Mac tetap terbuka.';

export function createHistoryLoader(options: HistoryLoaderOptions) {
  const pollMs = options.pollMs ?? 1_000;
  const timeoutMs = options.timeoutMs ?? 15_000;
  const inFlight = new Map<string, Promise<'loaded' | 'pending' | 'error' | 'stopped'>>();
  const again = new Set<string>();
  let run = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;

  async function load(id: string): Promise<'loaded' | 'pending' | 'error' | 'stopped'> {
    let result: 'loaded' | 'pending' | 'error' | 'stopped';
    do {
      again.delete(id);
      const res = await options.fetch(id);
      if (res.stopped) return 'stopped';
      if (!res.snapshot) result = 'pending';
      else if (options.apply(res.snapshot)) result = 'loaded';
      else result = res.snapshot.loadError ? 'error' : 'pending';
      // An update during the request may be newer than the answer, so read once more.
    } while (again.has(id) && options.isActive(id));
    return result;
  }

  function refresh(id: string) {
    const running = inFlight.get(id);
    if (running) {
      again.add(id);
      return running;
    }
    const next = load(id).finally(() => inFlight.delete(id));
    inFlight.set(id, next);
    return next;
  }

  function stop(): void {
    run += 1;
    clearTimeout(timer);
  }

  /** Show the chat's history; also keeps the chat watched so the host streams its updates. */
  function open(id: string): void {
    stop();
    const current = run;
    const deadline = Date.now() + timeoutMs;
    const alive = () => current === run && options.isActive(id);
    // An error left from an earlier attempt counts only after the host answered this one.
    let requested = false;

    async function poll(): Promise<void> {
      const result = await refresh(id);
      if (!alive() || result === 'loaded' || result === 'stopped') return;
      if (result === 'error' && requested) return;
      if (Date.now() >= deadline) {
        options.fail(id, TIMEOUT_MESSAGE);
        return;
      }
      timer = setTimeout(() => void poll(), pollMs);
    }

    void options.requestOpen(id).then(ok => {
      requested = true;
      if (!ok && alive()) options.fail(id, TIMEOUT_MESSAGE);
    });
    void poll();
  }

  return { open, refresh, stop };
}
