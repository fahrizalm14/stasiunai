// Bridge-owned persistent process sessions. A session belongs to the bridge service, not to a
// WebSocket, so a closed or reloaded UI no longer kills it and can attach again by turn ID.
// State lives in memory: if the bridge itself restarts, sessions are gone and report "missing".

/** @typedef {import('../src/platform/contract.js').Platform} Platform */
/**
 * @typedef {{ seq: number, channel: 'stdout' | 'stderr', data: string }} OutputEvent
 * @typedef {{
 *   id: string, handle: any, pid: number | null, events: OutputEvent[], bytes: number, nextSeq: number,
 *   dropped: boolean, exit: [number | null, string | null] | null, error: {message: string, code?: string} | null,
 *   listeners: Set<(event: string, args: any[]) => void>, timer: any,
 * }} Session
 */

const DEFAULT_LIMITS = { bufferBytes: 4 * 1024 * 1024, retainMs: 10 * 60_000, maxSessions: 16 };

function rpcError(code, message) {
  return Object.assign(new Error(message), { code });
}

/**
 * @param {{ platform: Platform, limits?: Partial<typeof DEFAULT_LIMITS> }} options
 */
export function createSessionHost({ platform, limits = {} }) {
  const { bufferBytes, retainMs, maxSessions } = { ...DEFAULT_LIMITS, ...limits };
  /** @type {Map<string, Session>} */
  const sessions = new Map();

  function emit(session, event, args) {
    for (const listener of [...session.listeners]) listener(event, args);
  }

  function trim(session) {
    while (session.bytes > bufferBytes && session.events.length > 1) {
      session.bytes -= session.events.shift().data.length;
      session.dropped = true;
    }
  }

  function scheduleRemoval(session) {
    session.timer = setTimeout(() => sessions.delete(session.id), retainMs);
    session.timer.unref?.();
  }

  function get(id) {
    const session = sessions.get(String(id));
    if (!session) throw rpcError('ESRCH', 'Sesi tidak ditemukan atau sudah dibersihkan.');
    return session;
  }

  return {
    /**
     * Start one process for a persistent turn ID. A second start for the same ID is rejected, so a
     * reconnecting UI can never spawn the turn twice.
     * @param {string} id @param {string} cmd @param {string[]} args @param {object} [opts]
     */
    start(id, cmd, args, opts = {}) {
      const key = String(id ?? '').trim();
      if (!key) throw rpcError('EINVAL', 'ID giliran wajib diisi.');
      if (sessions.has(key)) throw rpcError('EEXIST', 'Giliran ini sudah berjalan atau sudah selesai.');
      const running = [...sessions.values()].filter(item => !item.exit && !item.error).length;
      if (running >= maxSessions) throw rpcError('EAGAIN', 'Terlalu banyak sesi yang berjalan.');
      const handle = platform.proc.spawn(cmd, args, opts);
      /** @type {Session} */
      const session = {
        id: key, handle, pid: null, events: [], bytes: 0, nextSeq: 0, dropped: false,
        exit: null, error: null, listeners: new Set(), timer: null,
      };
      sessions.set(key, session);
      void Promise.resolve(handle.pid).then(pid => { session.pid = pid ?? null; }, () => {});
      for (const channel of /** @type {const} */ (['stdout', 'stderr'])) {
        handle.onOutput(channel, data => {
          const seq = session.nextSeq++;
          session.events.push({ seq, channel, data });
          session.bytes += data.length;
          trim(session);
          emit(session, channel, [data, seq]);
        });
      }
      handle.onExit((code, signal) => {
        session.exit = [code, signal];
        emit(session, 'exit', session.exit);
        scheduleRemoval(session);
      });
      handle.onError(error => {
        session.error = { message: error.message, code: error.code };
        emit(session, 'error', [session.error]);
        scheduleRemoval(session);
      });
      return key;
    },

    /**
     * Replay buffered output from `fromSeq`, then follow live events with no gap and no duplicate:
     * both happen synchronously, so no chunk can arrive in between.
     * @param {string} id @param {number} fromSeq
     * @param {(event: string, args: any[]) => void} listener
     * @returns {{ detach: () => void, firstSeq: number, lastSeq: number, truncated: boolean }}
     */
    attach(id, fromSeq, listener) {
      const session = get(id);
      const from = Number.isSafeInteger(fromSeq) && fromSeq > 0 ? fromSeq : 0;
      const firstSeq = session.events[0]?.seq ?? session.nextSeq;
      for (const item of session.events) if (item.seq >= from) listener(item.channel, [item.data, item.seq]);
      // An already finished session reports its terminal event once; it has nothing live to follow.
      if (session.error) listener('error', [session.error]);
      else if (session.exit) listener('exit', session.exit);
      else session.listeners.add(listener);
      return {
        detach: () => session.listeners.delete(listener),
        firstSeq, lastSeq: session.nextSeq - 1,
        // Output the UI asked for was already evicted from the ring buffer.
        truncated: session.dropped && from < firstSeq,
      };
    },

    /** @param {string} id */
    status(id) {
      const session = sessions.get(String(id));
      if (!session) return { state: 'missing' };
      const state = session.error ? 'error' : session.exit ? 'exited' : 'running';
      return { state, pid: session.pid, lastSeq: session.nextSeq - 1, exit: session.exit, error: session.error };
    },

    list() {
      return [...sessions.keys()].map(id => ({ id, ...this.status(id) }));
    },

    /** @param {string} id @param {string} data */
    write: (id, data) => get(id).handle.write(data),
    /** @param {string} id */
    end: id => get(id).handle.end(),
    /** Stop exactly this turn; other sessions are untouched. @param {string} id @param {string} [signal] */
    async kill(id, signal = 'SIGTERM') {
      const session = sessions.get(String(id));
      if (!session || session.exit || session.error) return;
      await session.handle.kill(signal);
    },

    /** Kill everything when the bridge service itself stops. */
    dispose() {
      for (const session of sessions.values()) {
        clearTimeout(session.timer);
        if (!session.exit && !session.error) void Promise.resolve(session.handle.kill('SIGKILL')).catch(() => {});
      }
      sessions.clear();
    },
  };
}
