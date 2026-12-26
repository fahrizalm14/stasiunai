/** @typedef {import('./contract.js').Platform} Platform */

function remoteError(data) {
  return Object.assign(new Error(data.message), { code: data.code });
}

function socketURL(url, token) {
  const base = new URL(url, globalThis.location?.href);
  const endpoint = new URL('/ws', base);
  endpoint.protocol = base.protocol === 'https:' || base.protocol === 'wss:' ? 'wss:' : 'ws:';
  endpoint.searchParams.set('token', token ?? base.searchParams.get('token') ?? '');
  return endpoint;
}

function connectBridge({
  url = globalThis.location?.href,
  token,
  WebSocket: Socket = globalThis.WebSocket,
} = /** @type {any} */ ({})) {
  const socket = new Socket(socketURL(url, token));
  const pending = new Map();
  const handles = new Map();
  let nextId = 0;
  const connectionError = () => remoteError({ code: 'ECONNRESET', message: 'Koneksi bridge terputus.' });
  const ready = new Promise((done, fail) => {
    socket.addEventListener('open', done, { once: true });
    socket.addEventListener('error', () => fail(connectionError()), { once: true });
    socket.addEventListener('close', () => fail(connectionError()), { once: true });
  });
  void ready.catch(() => {});

  socket.addEventListener('message', ({ data }) => {
    let message;
    try {
      message = JSON.parse(data);
    } catch {
      return;
    }
    if (message.handle !== undefined) {
      handles.get(message.handle)?.(message.event, message.args);
      if (message.event === 'exit' || message.event === 'error') handles.delete(message.handle);
      return;
    }
    const request = pending.get(message.id);
    if (!request) return;
    pending.delete(message.id);
    if (message.error) request.fail(remoteError(message.error));
    else request.done(message.result);
  });
  socket.addEventListener('close', () => {
    globalThis.removeEventListener?.('pagehide', close);
    const error = connectionError();
    for (const request of pending.values()) request.fail(error);
    for (const handle of handles.values()) handle('error', [{ message: error.message, code: error.code }]);
    pending.clear();
    handles.clear();
  });
  const close = () => socket.close();
  globalThis.addEventListener?.('pagehide', close, { once: true });

  async function request(id, method, args) {
    await ready;
    if (socket.readyState !== 1) throw connectionError();
    return new Promise((done, fail) => {
      pending.set(id, { done, fail });
      try {
        socket.send(JSON.stringify({ id, method, args }));
      } catch (error) {
        pending.delete(id);
        fail(error);
      }
    });
  }

  function call(method, ...args) {
    return request(++nextId, method, args);
  }

  /** Event fan-out for one remote handle; terminal events replay to late listeners. */
  function createHub(kind) {
    const subscribers = new Map();
    const terminal = new Map();
    // Session output can arrive (replay) before the caller subscribes; hold it until a listener exists.
    const held = new Map();
    function emit(event, values) {
      if (kind === 'session' && (event === 'stdout' || event === 'stderr') && !subscribers.has(event)) {
        held.set(event, [...(held.get(event) ?? []), values]);
        return;
      }
      if (event === 'error') {
        if (terminal.has('error') || terminal.has('exit')) return;
        values = [remoteError(values[0])];
        if (kind === 'pty') emit('exit', [{ exitCode: 1 }]);
      }
      if (event === 'error' || event === 'exit') terminal.set(event, values);
      for (const listener of subscribers.get(event) ?? []) listener(...values);
    }
    function listen(event, listener) {
      if (terminal.has(event)) queueMicrotask(() => listener(...terminal.get(event)));
      else {
        const listeners = subscribers.get(event) ?? [];
        listeners.push(listener);
        subscribers.set(event, listeners);
        for (const values of held.get(event) ?? []) listener(...values);
        held.delete(event);
      }
    }
    return { emit, listen, terminal };
  }

  function spawn(kind, args) {
    const id = ++nextId;
    const { emit, listen, terminal } = createHub(kind);
    handles.set(id, emit);
    const started = request(id, `${kind}.spawn`, args).catch(error => {
      handles.delete(id);
      emit('error', [{ message: error.message, code: error.code }]);
      return null;
    });
    async function control(method, ...params) {
      await started;
      if (terminal.has('exit') || terminal.has('error')) {
        if (method === 'kill' || method === 'end') return;
        throw terminal.get('error')?.[0] ?? remoteError({ code: 'ESRCH', message: 'Proses sudah berhenti.' });
      }
      return call(`${kind}.${method}`, id, ...params);
    }
    const shared = {
      onExit: listener => listen('exit', listener),
      write: data => control('write', data),
      kill: signal => kind === 'pty' ? control('kill') : control('kill', signal ?? 'SIGTERM'),
    };
    if (kind === 'pty') return {
      ...shared,
      onData: listener => listen('data', listener),
      onError: listener => listen('error', listener),
      resize: (cols, rows) => control('resize', cols, rows),
    };
    return {
      ...shared,
      pid: started,
      onOutput: listen,
      onError: listener => listen('error', listener),
      end: () => control('end'),
    };
  }

  /**
   * Persistent sessions: the bridge owns the process by turn ID, so a new socket can attach again.
   * Output listeners receive (chunk, seq); pass the last seen seq + 1 to resume without duplicates.
   * @param {string} turnId @param {{start?: any[], fromSeq?: number}} input
   */
  function openSession(turnId, { start, fromSeq = 0 }) {
    const id = ++nextId;
    const { emit, listen, terminal } = createHub('session');
    let lastSeq = fromSeq - 1;
    // Track the sequence here, not through a listener, so output stays held until the caller subscribes.
    handles.set(id, (event, values) => {
      if ((event === 'stdout' || event === 'stderr') && Number.isSafeInteger(values?.[1])) {
        lastSeq = Math.max(lastSeq, values[1]);
      }
      emit(event, values);
    });
    const fail = error => {
      handles.delete(id);
      emit('error', [{ message: error.message, code: error.code }]);
      return null;
    };
    const ready = (async () => {
      if (start) await request(++nextId, 'session.start', [turnId, ...start]);
      return request(id, 'session.attach', [turnId, fromSeq]);
    })().catch(fail);
    const done = () => terminal.has('exit') || terminal.has('error');
    async function control(method, ...params) {
      await ready;
      if (done() && method !== 'kill' && method !== 'end') {
        throw terminal.get('error')?.[0] ?? remoteError({ code: 'ESRCH', message: 'Proses sudah berhenti.' });
      }
      if (done()) return;
      return call(`session.${method}`, turnId, ...params);
    }
    return {
      turnId,
      /** Resolves with {firstSeq, lastSeq, truncated}, or null when the session is missing. */
      attached: ready,
      lastSeq: () => lastSeq,
      onOutput: listen,
      onExit: listener => listen('exit', listener),
      onError: listener => listen('error', listener),
      write: data => control('write', data),
      end: () => control('end'),
      kill: signal => control('kill', signal ?? 'SIGTERM'),
    };
  }

  function namespace(group, names) {
    return Object.fromEntries(names.map(name => [name, (...args) => call(`${group}.${name}`, ...args)]));
  }

  /** @type {Platform & {sessions?: any}} */
  const platform = {
    kind: 'bridge',
    accessState: () => call('accessState'),
    requestAccess: () => call('requestAccess'),
    proc: {
      spawn: (...args) => /** @type {any} */ (spawn('proc', args)),
      run: (...args) => call('proc.run', ...args),
    },
    fs: /** @type {any} */ (namespace('fs', ['readText', 'writeText', 'appendText', 'list', 'exists', 'mkdirp', 'trash', 'rename', 'home'])),
    pty: { spawn: (...args) => /** @type {any} */ (spawn('pty', args)) },
    // Bridge-only extension (not part of the host contract): processes that survive a closed socket.
    sessions: {
      start: (turnId, cmd, args, opts = {}) => openSession(turnId, { start: [cmd, args, opts] }),
      attach: (turnId, fromSeq = 0) => openSession(turnId, { fromSeq }),
      status: turnId => call('session.status', turnId),
      list: () => call('session.list'),
      kill: (turnId, signal) => call('session.kill', turnId, signal ?? 'SIGTERM'),
    },
    app: /** @type {any} */ (namespace('app', ['notify', 'setBadge', 'openPath'])),
  };
  return { platform, close };
}

/** @returns {Platform} */
export function createBridgePlatform(options) {
  return connectBridge(options).platform;
}

export async function createPlatform({ timeout = 5_000, ...options } = {}) {
  const { platform, close } = connectBridge(options);
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => reject(remoteError({
      code: 'ETIMEDOUT', message: 'Bridge tidak merespons.',
    })), timeout);
  });
  try {
    await Promise.race([platform.accessState(), deadline]);
    return platform;
  } catch (error) {
    close();
    throw error;
  } finally {
    clearTimeout(timer);
  }
}
