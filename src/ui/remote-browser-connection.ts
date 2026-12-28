// Keeps the phone's live connection to the Mac: liveness check, reconnects and the status shown to the user.

export type RemoteConnection = 'connecting' | 'online' | 'reconnecting' | 'offline';

/** No message for this long on a visible page means the socket is dead (the Mac sends one every 20 s). */
export const SILENCE_LIMIT_MS = 45_000;
/** After the page or the network comes back, a socket silent for longer than this is replaced. */
export const RESUME_SILENCE_MS = 25_000;
export const OFFLINE_GRACE_MS = 5_000;
const CONNECT_TIMEOUT_MS = 15_000;
/** On resume, an attempt older than this probably started on a network that is gone. */
const STALE_ATTEMPT_MS = 5_000;
/** Close code of a host that ended this session on purpose. */
const SESSION_CLOSED = 4001;

export interface LiveSocketHooks {
  /** False once a newer attempt, or a stop, replaced this one. */
  shouldOpen: () => boolean;
  onOpen: () => void;
  onEvent: (event: unknown) => void;
  onHeartbeat: () => void;
  onClose: (code: number) => void;
}

export interface ConnectionEnvironment {
  now: () => number;
  setTimer: (run: () => void, ms: number) => unknown;
  clearTimer: (timer: unknown) => void;
  isVisible: () => boolean;
  /** Target of `visibilitychange`. */
  page: EventTarget;
  /** Target of `online`. */
  network: EventTarget;
}

export interface RemoteConnectionOptions {
  /** Open one socket. Resolves false (or rejects) when no socket was opened. */
  open: (hooks: LiveSocketHooks) => Promise<boolean>;
  /** Close the current socket, if any. */
  close: () => void;
  onStatus: (status: RemoteConnection) => void;
  onEvent: (event: unknown) => void;
  onSessionClosed: () => void;
  onVisible: () => void;
  environment?: ConnectionEnvironment;
}

function browserEnvironment(): ConnectionEnvironment {
  return {
    now: () => Date.now(),
    setTimer: (run, ms) => window.setTimeout(run, ms),
    clearTimer: timer => window.clearTimeout(timer as number | undefined),
    isVisible: () => document.visibilityState === 'visible',
    page: document,
    network: window,
  };
}

export function createRemoteConnection(options: RemoteConnectionOptions) {
  const env = options.environment ?? browserEnvironment();
  let running = false;
  let status: RemoteConnection = 'connecting';
  // Every attempt gets a new number; callbacks carrying an older one are ignored.
  let generation = 0;
  let attempt = 0;
  let connectingSince: number | null = null;
  let lastMessageAt = 0;
  let heartbeatSeen = false;
  let retryTimer: unknown;
  let connectTimer: unknown;
  let silenceTimer: unknown;
  let graceTimer: unknown;

  function setStatus(next: RemoteConnection): void {
    if (status === next) return;
    status = next;
    options.onStatus(next);
  }

  function clearSocketTimers(): void {
    env.clearTimer(retryTimer);
    env.clearTimer(connectTimer);
    env.clearTimer(silenceTimer);
    silenceTimer = undefined;
  }

  function dropSocket(): void {
    generation += 1;
    connectingSince = null;
    heartbeatSeen = false;
    clearSocketTimers();
    options.close();
  }

  function showReconnecting(): void {
    env.clearTimer(graceTimer);
    graceTimer = env.setTimer(() => setStatus('offline'), OFFLINE_GRACE_MS);
    setStatus('reconnecting');
  }

  function watchSilence(): void {
    if (!heartbeatSeen || silenceTimer !== undefined) return;
    const remaining = Math.max(0, SILENCE_LIMIT_MS - (env.now() - lastMessageAt));
    silenceTimer = env.setTimer(() => {
      silenceTimer = undefined;
      // A hidden page may be frozen, so it is judged when it becomes visible again.
      if (!env.isVisible()) return;
      if (env.now() - lastMessageAt >= SILENCE_LIMIT_MS) reconnectNow();
      else watchSilence();
    }, remaining);
  }

  function received(): void {
    lastMessageAt = env.now();
    watchSilence();
  }

  function lost(): void {
    dropSocket();
    // Failed retries keep the status, and its running grace period, as they are.
    if (status === 'online' || status === 'connecting') showReconnecting();
    retryTimer = env.setTimer(connect, Math.min(10_000, 1_000 * 1.6 ** attempt));
    attempt += 1;
  }

  function connect(): void {
    dropSocket();
    const id = generation;
    const isCurrent = () => running && id === generation;
    connectingSince = env.now();
    connectTimer = env.setTimer(lost, CONNECT_TIMEOUT_MS);
    options.open({
      shouldOpen: isCurrent,
      onOpen() {
        if (!isCurrent()) return;
        env.clearTimer(connectTimer);
        env.clearTimer(graceTimer);
        connectingSince = null;
        attempt = 0;
        lastMessageAt = env.now();
        setStatus('online');
      },
      onEvent(event) {
        if (!isCurrent()) return;
        received();
        options.onEvent(event);
      },
      onHeartbeat() {
        if (!isCurrent()) return;
        heartbeatSeen = true;
        received();
      },
      onClose(code) {
        if (!isCurrent()) return;
        lost();
        if (code === SESSION_CLOSED) options.onSessionClosed();
      },
    }).then(
      opened => { if (!opened && isCurrent()) lost(); },
      () => { if (isCurrent()) lost(); },
    );
  }

  function reconnectNow(): void {
    attempt = 0;
    showReconnecting();
    connect();
  }

  function resume(): void {
    if (connectingSince !== null) {
      if (env.now() - connectingSince > STALE_ATTEMPT_MS) reconnectNow();
    } else if (status !== 'online' || env.now() - lastMessageAt > RESUME_SILENCE_MS) {
      reconnectNow();
    } else {
      watchSilence();
    }
  }

  function onVisibilityChange(): void {
    if (!env.isVisible()) return;
    resume();
    options.onVisible();
  }

  function stop(): void {
    running = false;
    env.clearTimer(graceTimer);
    env.page.removeEventListener('visibilitychange', onVisibilityChange);
    env.network.removeEventListener('online', resume);
    dropSocket();
  }

  function start(): void {
    if (running) stop();
    running = true;
    attempt = 0;
    status = 'connecting';
    env.page.addEventListener('visibilitychange', onVisibilityChange);
    env.network.addEventListener('online', resume);
    connect();
  }

  return { start, stop };
}
