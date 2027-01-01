import type { ExecResult, Platform, ProcessHandle } from './contract.js';

export interface FakeSample {
  stdout?: string;
  stderr?: string;
  code?: number | null;
  signal?: string | null;
}

export interface FakeScenarioInput {
  agent: string;
  cmd: string;
  args: string[];
  resume: boolean;
}

export interface FakePlatformOptions {
  home?: string;
  /** Initial file contents by path. */
  files?: Record<string, string>;
  delay?: number;
  chunkSize?: number;
  scenario?: string | ((input: FakeScenarioInput) => string | undefined);
  loadSample?: (name: string) => FakeSample | Promise<FakeSample>;
  /** Put the CLI files in their built-in locations. Set false to simulate missing CLIs. */
  installedClis?: boolean;
  /** PATH printed by `/usr/bin/env` with no arguments (the login PATH probe). */
  loginPath?: string;
}

/** Built-in CLI locations, present unless `installedClis` is false. */
function defaultCliFiles(home: string): Record<string, string> {
  return {
    [`${home}/.local/bin/claude`]: '',
    [`${home}/.local/bin/agy`]: '',
    [`${home}/.bun/bin/bun`]: '',
    [`${home}/.bun/install/global/node_modules/@openai/codex/bin/codex.js`]: '',
  };
}

const samplePath = 'docs/reference/cli-samples/';

function fsError(code: string, path: string) {
  return Object.assign(new Error(`${code}: ${path}`), { code });
}

function memoryFiles(home: string, initial: Record<string, string>): Platform['fs'] {
  // A null value marks a folder.
  const files = new Map<string, string | null>([['/', null]]);
  function pathOf(path: string) {
    const absolute = path === '~' ? home : path.startsWith('~/')
      ? home + path.slice(1) : path.startsWith('/') ? path : `${home}/${path}`;
    const parts: string[] = [];
    for (const segment of absolute.split('/')) {
      if (segment === '..') parts.pop();
      else if (segment && segment !== '.') parts.push(segment);
    }
    return '/' + parts.join('/');
  }
  const parentOf = (path: string) => path.slice(0, path.lastIndexOf('/')) || '/';
  function requireDir(path: string) {
    if (!files.has(path)) throw fsError('ENOENT', path);
    if (files.get(path) !== null) throw fsError('ENOTDIR', path);
  }
  function mkdir(path: string) {
    if (!files.has(path)) {
      mkdir(parentOf(path));
      files.set(path, null);
    }
    requireDir(path);
  }
  function read(path: string) {
    const data = files.get(path);
    if (data === undefined) throw fsError('ENOENT', path);
    if (data === null) throw fsError('EISDIR', path);
    return data;
  }
  function write(path: string, data: string) {
    requireDir(parentOf(path));
    if (files.get(path) === null) throw fsError('EISDIR', path);
    files.set(path, data);
  }
  function rename(source: string, dest: string) {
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
          name: name.slice(name.lastIndexOf('/') + 1), isFile: value !== null,
          isDirectory: value === null, isSymbolicLink: false,
        }));
    },
    async rename(from, to) { rename(pathOf(from), pathOf(to)); },
    async trash(path) {
      const source = pathOf(path);
      const name = source.slice(source.lastIndexOf('/') + 1);
      const folder = `${home}/.Trash`;
      mkdir(folder);
      let dest = `${folder}/${name}`;
      for (let index = 1; files.has(dest); index++) dest = `${folder}/${name}-${index}`;
      rename(source, dest);
    },
  };
}

function startReplay(
  pid: number, load: () => Promise<FakeSample>, delay: number, chunkSize: number,
): ProcessHandle {
  type Exit = [code: number | null, signal: string | null];
  type Channel = 'stdout' | 'stderr' | 'exit' | 'error';
  const subscribers: Record<Channel, ((...args: any[]) => void)[]> = { stdout: [], stderr: [], exit: [], error: [] };
  let timer: ReturnType<typeof setTimeout> | undefined;
  let exit: Exit | undefined;
  let failure: Error | undefined;
  function emit(type: Channel, ...args: any[]) {
    for (const listener of subscribers[type]) listener(...args);
  }
  function finish(...values: Exit) {
    if (exit) return;
    clearTimeout(timer);
    exit = values;
    emit('exit', ...values);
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
      failure = error as Error;
      emit('error', error);
      finish(null, null);
    }
  }
  timer = setTimeout(start, delay);
  return {
    pid: Promise.resolve(pid),
    onOutput(event, listener) { subscribers[event].push(listener); },
    onExit(listener) {
      const values = exit;
      if (values) queueMicrotask(() => listener(...values));
      else subscribers.exit.push(listener);
    },
    onError(listener) {
      const error = failure;
      if (error) queueMicrotask(() => listener(error));
      else subscribers.error.push(listener);
    },
    async write() {},
    async end() {},
    async kill(signal = 'SIGTERM') { finish(null, signal); },
  };
}

async function fetchSample(name: string): Promise<FakeSample> {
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

export function createFakePlatform({
  home = '/home/stasiunai',
  files = {},
  delay = 10,
  chunkSize = 256,
  scenario,
  loadSample = fetchSample,
  installedClis = true,
  loginPath = '/usr/bin:/bin',
}: FakePlatformOptions = {}): Platform {
  let pid = 0;
  const fs = memoryFiles(home, {
    '~/.codex/models_cache.json': JSON.stringify({
      models: [{ slug: 'gpt-6.2-sol', display_name: 'GPT-6.2 Sol',
        supported_reasoning_levels: ['low', 'medium', 'high', 'xhigh'] }],
    }),
    ...(installedClis ? defaultCliFiles(home) : {}),
    ...files,
  });
  const granted = async () => 'granted' as const;

  async function load(cmd: string, args: string[]): Promise<FakeSample> {
    // The bridge uses a subprocess to resolve paths even on the symlink-free memory filesystem.
    if (cmd === '/usr/bin/perl' && args[0] === '-MCwd=realpath' && args[3] === '--') {
      const path = args[4];
      if (!path || !await fs.exists(path)) throw fsError('ENOENT', path);
      return { stdout: path };
    }
    if (cmd === '/usr/bin/env' && args.length === 0) return { stdout: `PATH=${loginPath}\n` };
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

  function spawn(cmd: string, args: string[]) {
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
        let timer: ReturnType<typeof setTimeout> | undefined;
        let stdout = '';
        let stderr = '';
        try {
          return await new Promise<ExecResult>((done, fail) => {
            handle.onOutput('stdout', chunk => { stdout += chunk; });
            handle.onOutput('stderr', chunk => { stderr += chunk; });
            handle.onError(fail);
            handle.onExit((code, signal) => done({ stdout, stderr, code, signal, truncated: false }));
            if (opts.timeout !== undefined && opts.timeout > 0) timer = setTimeout(() => { void handle.kill('SIGKILL'); }, opts.timeout);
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
