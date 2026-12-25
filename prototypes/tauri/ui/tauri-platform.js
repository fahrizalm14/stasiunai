// Prototype platform: maps the contract to the Rust commands. `kind` stays 'desktop' so the UI is unchanged.
const { invoke, Channel } = /** @type {any} */ (window).__TAURI__.core;
const OUTPUT_LIMIT = 16 * 1024 * 1024;

const failure = error => Object.assign(new Error(error?.message ?? String(error)), { code: error?.code });
const call = (name, args) => invoke(name, args).catch(error => { throw failure(error); });

function spawn(cmd, args, opts = {}) {
  const listeners = { stdout: [], stderr: [], exit: [], error: [] };
  const held = { stdout: [], stderr: [] };
  let exit;
  let failed;
  const channel = new Channel();
  channel.onmessage = message => {
    if (message.event === 'exit') {
      exit = [message.code, message.signal];
      for (const listener of listeners.exit) listener(...exit);
    } else if (listeners[message.event].length) {
      for (const listener of listeners[message.event]) listener(message.data);
    } else held[message.event].push(message.data);
  };
  const started = call('proc_spawn', { cmd, args, cwd: opts.cwd, env: opts.env, onEvent: channel }).catch(error => {
    failed = error;
    for (const listener of listeners.error) listener(error);
    return null;
  });
  async function control(name, params) {
    const info = await started;
    if (!info) {
      if (name === 'proc_write') throw failed;
      return;
    }
    if (exit && name !== 'proc_write') return;
    await call(name, { id: info.id, ...params });
  }
  return {
    pid: started.then(info => info?.pid ?? null),
    onOutput(event, listener) {
      listeners[event].push(listener);
      for (const data of held[event].splice(0)) listener(data);
    },
    onExit(listener) { if (exit) queueMicrotask(() => listener(...exit)); else listeners.exit.push(listener); },
    onError(listener) { if (failed) queueMicrotask(() => listener(failed)); else listeners.error.push(listener); },
    write: data => control('proc_write', { data }),
    end: () => control('proc_end'),
    kill: (signal = 'SIGTERM') => control('proc_kill', { signal }),
  };
}

function run(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    const handle = spawn(cmd, args, opts);
    const output = { stdout: '', stderr: '', truncated: false };
    let timer;
    for (const event of ['stdout', 'stderr']) handle.onOutput(event, chunk => {
      const room = OUTPUT_LIMIT - output[event].length;
      if (chunk.length > room) output.truncated = true;
      output[event] += chunk.slice(0, room);
    });
    handle.onError(error => { clearTimeout(timer); reject(error); });
    handle.onExit((code, signal) => { clearTimeout(timer); resolve({ ...output, code, signal }); });
    if (opts.timeout > 0) timer = setTimeout(() => void handle.kill('SIGKILL'), opts.timeout);
    void (async () => {
      if (opts.input != null) await handle.write(opts.input).catch(() => {});
      await handle.end();
    })().catch(() => {});
  });
}

function spawnPty({ cwd = '~', cols = 80, rows = 24 } = {}) {
  const listeners = { data: [], exit: [], error: [] };
  let held = '';
  let exit;
  let failed;
  const channel = new Channel();
  channel.onmessage = message => {
    if (message.event === 'exit') {
      exit = { exitCode: message.code };
      for (const listener of listeners.exit) listener(exit);
    } else if (listeners.data.length) {
      for (const listener of listeners.data) listener(message.data);
    } else held += message.data;
  };
  const started = call('pty_spawn', { cwd, cols, rows, onEvent: channel }).catch(error => {
    failed = error;
    for (const listener of listeners.error) listener(error);
    return null;
  });
  const control = async (name, params) => {
    const id = await started;
    if (id !== null) await call(name, { id, ...params });
  };
  return {
    onData(listener) {
      listeners.data.push(listener);
      if (held) listener(held);
      held = '';
    },
    onExit(listener) { if (exit) queueMicrotask(() => listener(exit)); else listeners.exit.push(listener); },
    onError(listener) { if (failed) queueMicrotask(() => listener(failed)); else listeners.error.push(listener); },
    write: data => control('pty_write', { data }),
    resize: (cols, rows) => control('pty_resize', { cols, rows }),
    kill: () => control('pty_kill'),
  };
}

export function createTauriPlatform() {
  const granted = async () => 'granted';
  return {
    kind: 'desktop',
    accessState: granted,
    requestAccess: granted,
    proc: { spawn, run },
    fs: {
      readText: path => call('fs_read_text', { path }),
      writeText: (path, data) => call('fs_write_text', { path, data }),
      appendText: (path, data) => call('fs_append_text', { path, data }),
      list: path => call('fs_list', { path }),
      exists: path => call('fs_exists', { path }),
      mkdirp: path => call('fs_mkdirp', { path }),
      trash: path => call('fs_trash', { path }),
      rename: (from, to) => call('fs_rename', { from, to }),
      home: () => call('fs_home'),
    },
    pty: { spawn: spawnPty },
    app: {
      async notify() { return false; },
      async notificationAccessState() { return 'unavailable'; },
      async requestNotificationAccess() { return 'unavailable'; },
      async setBadge() {},
      async openPath(path) { await run('/usr/bin/open', [path]); },
    },
  };
}
