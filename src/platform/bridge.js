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
} = {}) {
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

  function spawn(kind, args) {
    const id = ++nextId;
    const subscribers = new Map();
    const terminal = new Map();
    function emit(event, values) {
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
      }
    }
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

  function namespace(group, names) {
    return Object.fromEntries(names.map(name => [name, (...args) => call(`${group}.${name}`, ...args)]));
  }

  /** @type {Platform} */
  const platform = {
    kind: 'bridge',
    accessState: () => call('accessState'),
    requestAccess: () => call('requestAccess'),
    proc: {
      spawn: (...args) => spawn('proc', args),
      run: (...args) => call('proc.run', ...args),
    },
    fs: namespace('fs', ['readText', 'writeText', 'appendText', 'list', 'exists', 'mkdirp', 'trash', 'rename', 'home']),
    pty: { spawn: (...args) => spawn('pty', args) },
    app: namespace('app', ['notify', 'setBadge', 'openPath']),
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
