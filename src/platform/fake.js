/** @typedef {import('./contract.js').Platform} Platform */

const samplePath = 'docs/reference/cli-samples/';

function fsError(code, path) {
  return Object.assign(new Error(`${code}: ${path}`), { code });
}

function memoryFiles(home, initial) {
  const files = new Map([['/', null]]);
  function pathOf(path) {
    const absolute = path === '~' ? home : path.startsWith('~/')
      ? home + path.slice(1) : path.startsWith('/') ? path : `${home}/${path}`;
    const parts = [];
    for (const segment of absolute.split('/')) {
      if (segment === '..') parts.pop();
      else if (segment && segment !== '.') parts.push(segment);
    }
    return '/' + parts.join('/');
  }
  const parentOf = path => path.slice(0, path.lastIndexOf('/')) || '/';
  function requireDir(path) {
    if (!files.has(path)) throw fsError('ENOENT', path);
    if (files.get(path) !== null) throw fsError('ENOTDIR', path);
  }
  function mkdir(path) {
    if (!files.has(path)) {
      mkdir(parentOf(path));
      files.set(path, null);
    }
    requireDir(path);
  }
  function read(path) {
    if (!files.has(path)) throw fsError('ENOENT', path);
    if (files.get(path) === null) throw fsError('EISDIR', path);
    return files.get(path);
  }
  function write(path, data) {
    requireDir(parentOf(path));
    if (files.get(path) === null) throw fsError('EISDIR', path);
    files.set(path, data);
  }
  function rename(source, dest) {
    if (!files.has(source)) throw fsError('ENOENT', source);
    if (dest === source) return;
    if (source === '/' || dest.startsWith(source + '/')) throw fsError('EINVAL', dest);
    requireDir(parentOf(dest));
    if (files.get(dest) === null) {
      if (files.get(source) !== null) throw fsError('EISDIR', dest);
      if ([...files.keys()].some(path => path.startsWith(dest + '/'))) throw fsError('ENOTEMPTY', dest);
    } else if (files.get(source) === null && files.has(dest)) throw fsError('ENOTDIR', dest);
    for (const [path, value] of [...files]) {
      if (path === source || path.startsWith(source + '/')) {
        files.delete(path);
        files.set(dest + path.slice(source.length), value);
      }
    }
  }
  mkdir(home);
  for (const [path, data] of Object.entries(initial)) {
    const absolute = pathOf(path);
    mkdir(parentOf(absolute));
    write(absolute, data);
  }
  return {
    home: async () => home,
    readText: async path => read(pathOf(path)),
    async writeText(path, data) { write(pathOf(path), data); },
    async appendText(path, data) {
      const absolute = pathOf(path);
      write(absolute, (files.has(absolute) ? read(absolute) : '') + data);
    },
    async exists(path) { return files.has(pathOf(path)); },
    async mkdirp(path) { mkdir(pathOf(path)); },
    async list(path) {
      const folder = pathOf(path);
      requireDir(folder);
      return [...files].filter(([name]) => name !== folder && parentOf(name) === folder)
        .map(([name, value]) => ({
          name: name.split('/').pop(), isFile: value !== null,
          isDirectory: value === null, isSymbolicLink: false,
        }));
    },
    async rename(from, to) { rename(pathOf(from), pathOf(to)); },
    async trash(path) {
      const source = pathOf(path);
      const name = source.split('/').pop();
      const folder = `${home}/.Trash`;
      mkdir(folder);
      let dest = `${folder}/${name}`;
      for (let index = 1; files.has(dest); index++) dest = `${folder}/${name}-${index}`;
      rename(source, dest);
    },
  };
}

function startReplay(pid, load, delay, chunkSize) {
  const subscribers = { stdout: [], stderr: [], exit: [], error: [] };
  let timer;
  let exit;
  let failure;
  function emit(type, ...args) {
    for (const listener of subscribers[type]) listener(...args);
  }
  function finish(code, signal) {
    if (exit) return;
    clearTimeout(timer);
    exit = [code, signal];
    emit('exit', ...exit);
  }
  async function start() {
    try {
      const { stdout = '', stderr = '', code = 0, signal = null } = await load();
      if (exit) return;
      let offset = 0;
      function pump() {
        if (exit) return;
        if (offset < stdout.length) {
          emit('stdout', stdout.slice(offset, offset + chunkSize));
          offset += chunkSize;
          if (!exit) timer = setTimeout(pump, delay);
        } else {
          if (stderr) emit('stderr', stderr);
          finish(code, signal);
        }
      }
      pump();
    } catch (error) {
      if (exit) return;
      failure = error;
      emit('error', error);
      finish(null, null);
    }
  }
  timer = setTimeout(start, delay);
  return {
    pid: Promise.resolve(pid),
    onOutput(event, listener) { subscribers[event].push(listener); },
    onExit(listener) {
      if (exit) queueMicrotask(() => listener(...exit));
      else subscribers.exit.push(listener);
    },
    onError(listener) {
      if (failure) queueMicrotask(() => listener(failure));
      else subscribers.error.push(listener);
    },
    async write() {},
    async end() {},
    async kill(signal = 'SIGTERM') { finish(null, signal); },
  };
}

async function fetchSample(name) {
  const documentBase = typeof document === 'undefined' ? undefined : document.baseURI;
  const sampleBase = documentBase
    ? new URL(samplePath, documentBase)
    : new URL(`../../${samplePath}`, import.meta.url);
  const response = await fetch(new URL(`${name}.jsonl`, sampleBase));
  if (!response.ok) throw fsError('ENOENT', `${name}.jsonl`);
  const stdout = await response.text();
  const meta = await fetch(new URL(`${name}.meta.json`, sampleBase))
    .then(value => value.ok ? value.json() : null)
    .catch(error => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
  return {
    stdout, stderr: meta?.stderr ?? '',
    code: meta && Object.hasOwn(meta, 'code') ? meta.code : 0, signal: meta?.signal ?? null,
  };
}

/** @param {any} [options]
 * @returns {Platform} */
export function createFakePlatform({
  home = '/home/stasiunai',
  files = {},
  delay = 10,
  chunkSize = 256,
  scenario,
  loadSample = fetchSample,
} = {}) {
  let pid = 0;
  const fs = memoryFiles(home, {
    '~/.codex/models_cache.json': JSON.stringify({
      models: [{ slug: 'gpt-6.2-sol', display_name: 'GPT-6.2 Sol',
        supported_reasoning_levels: ['low', 'medium', 'high', 'xhigh'] }],
    }),
    ...files,
  });
  /** @returns {Promise<'granted'>} */
  const granted = async () => 'granted';

  async function load(cmd, args) {
    // Agents may start through `env NAME=value command`, as on a real host.
    if (cmd === '/usr/bin/env') {
      const at = args.findIndex(arg => !/^\w+=/.test(arg));
      return load(args[at], args.slice(at + 1));
    }
    const file = cmd.split('/').pop();
    const agent = file === 'claude' || file === 'agy' ? file
      : /\/codex\.js$/.test(args[0] ?? '') ? 'codex' : null;
    if (!agent) throw fsError('ENOENT', cmd);
    if (agent === 'agy' && args[0] === 'models') {
      return { stdout: 'ID  Nama\ngemini-4-neon-low  Gemini 4 Neon (Low)\ngemini-4-neon-high  Gemini 4 Neon (High)\n' };
    }
    if (agent === 'agy' && args[0] === 'usage') return { stdout: 'Gemini 4 Neon  80% remaining\n' };
    const resume = agent === 'claude' ? args.includes('--resume')
      : agent === 'agy' ? args.some(arg => arg.startsWith('--conversation='))
        : args[1] === 'exec' && args[2] === 'resume';
    const sample = typeof scenario === 'function' ? scenario({ agent, cmd, args, resume }) : scenario;
    return loadSample(`${agent}-${sample ?? (resume ? 'turn2' : 'turn1')}`);
  }

  function spawn(cmd, args) {
    if (!cmd.startsWith('/')) throw fsError('EINVAL', cmd);
    return startReplay(++pid, () => load(cmd, args), delay, Math.max(1, chunkSize));
  }

  return {
    kind: 'fake',
    accessState: granted,
    requestAccess: granted,
    proc: {
      spawn,
      async run(cmd, args, opts = {}) {
        const handle = spawn(cmd, args);
        let timer;
        let stdout = '';
        let stderr = '';
        try {
          return await new Promise((done, fail) => {
            handle.onOutput('stdout', chunk => { stdout += chunk; });
            handle.onOutput('stderr', chunk => { stderr += chunk; });
            handle.onError(fail);
            handle.onExit((code, signal) => done({ stdout, stderr, code, signal, truncated: false }));
            if (opts.timeout > 0) timer = setTimeout(() => { void handle.kill('SIGKILL'); }, opts.timeout);
          });
        } finally {
          clearTimeout(timer);
        }
      },
    },
    fs,
    pty: { spawn() { throw fsError('ENOSYS', 'pty'); } },
    app: { async notify() {}, async setBadge() {}, async openPath() {} },
  };
}

export { createFakePlatform as createPlatform };
