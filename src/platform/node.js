import { spawn as spawnChild } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { basename, extname, isAbsolute, join, resolve } from 'node:path';
import process from 'node:process';

/** @typedef {import('./contract.js').Platform} Platform */
/** @typedef {import('./contract.js').ProcessHandle} ProcessHandle */
/** @typedef {import('./contract.js').ExecResult} ExecResult */

const require = createRequire(import.meta.url);
const outputLimit = 16 * 1024 * 1024;

function expand(path) {
  if (path === '~') return homedir();
  return path.startsWith('~/') ? join(homedir(), path.slice(2)) : path;
}

function assertCommand(cmd) {
  if (!isAbsolute(cmd)) {
    throw Object.assign(new Error('Path perintah harus absolut.'), { code: 'EINVAL' });
  }
}

/** @returns {ProcessHandle} */
export function spawnProcess(cmd, args, opts = {}) {
  assertCommand(cmd);
  const group = process.platform !== 'win32';
  const child = spawnChild(cmd, args, {
    cwd: opts.cwd == null ? undefined : expand(opts.cwd),
    env: opts.env ? { ...process.env, ...opts.env } : undefined,
    shell: false,
    detached: group,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const streams = { stdout: child.stdout, stderr: child.stderr };
  for (const stream of Object.values(streams)) stream.setEncoding('utf8');
  child.stdin.on('error', () => {});

  const exitListeners = [];
  const errorListeners = [];
  /** @type {[number | null, string | null] | undefined} */
  let exit;
  let failure;
  child.once('error', error => {
    failure = error;
    for (const listener of errorListeners) listener(error);
  });
  // close follows exit and the final stdout/stderr data.
  child.once('close', (code, signal) => {
    exit = [code ?? null, signal ?? null];
    for (const listener of exitListeners) listener(...exit);
  });

  return {
    pid: Promise.resolve(child.pid ?? null),
    onOutput: (event, listener) => { streams[event].on('data', listener); },
    onExit(listener) {
      if (exit) queueMicrotask(() => listener(...exit));
      else exitListeners.push(listener);
    },
    onError(listener) {
      if (failure) queueMicrotask(() => listener(failure));
      else errorListeners.push(listener);
    },
    write: data => new Promise((done, fail) => {
      child.stdin.write(data, error => { if (error) fail(error); else done(); });
    }),
    end: () => new Promise((done, fail) => {
      if (child.stdin.destroyed || child.stdin.writableEnded) return done();
      const ended = error => {
        child.stdin.off('error', ended);
        if (error) fail(error);
        else done();
      };
      child.stdin.once('error', ended);
      child.stdin.end(ended);
    }),
    async kill(signal = 'SIGTERM') {
      if (exit || !child.pid) return;
      try {
        if (group) process.kill(-child.pid, signal);
        else child.kill(signal);
      } catch (error) {
        if (error.code !== 'ESRCH') throw error;
      }
    },
  };
}

/** @returns {Promise<ExecResult>} */
export async function collectProcess(spawn, cmd, args, opts = {}) {
  const handle = spawn(cmd, args, opts);
  const output = { stdout: '', stderr: '', truncated: false };
  let timer;
  const result = new Promise((done, fail) => {
    handle.onError(fail);
    handle.onExit((code, signal) => done({ ...output, code, signal }));
    for (const event of ['stdout', 'stderr']) {
      handle.onOutput(event, chunk => {
        const room = outputLimit - output[event].length;
        if (chunk.length > room) output.truncated = true;
        output[event] += chunk.slice(0, room);
      });
    }
    if (opts.timeout > 0) timer = setTimeout(() => { void handle.kill('SIGKILL').catch(fail); }, opts.timeout);
    void (async () => {
      if (opts.input != null) await handle.write(opts.input);
      await handle.end();
    })().catch(error => {
      // An exited process may close its input before consuming it.
      if (['EPIPE', 'ERR_STREAM_DESTROYED', 'ERR_STREAM_PREMATURE_CLOSE'].includes(error.code)) return;
      void handle.kill('SIGKILL').catch(() => {});
      fail(error);
    });
  });
  try {
    return await result;
  } finally {
    clearTimeout(timer);
  }
}

async function list(path) {
  return (await fs.readdir(expand(path), { withFileTypes: true })).map(entry => ({
    name: entry.name,
    isFile: entry.isFile(),
    isDirectory: entry.isDirectory(),
    isSymbolicLink: entry.isSymbolicLink(),
  }));
}

async function exists(path) {
  try {
    await fs.lstat(expand(path));
    return true;
  } catch (error) {
    if (['ENOENT', 'ENOTDIR'].includes(error.code)) return false;
    throw error;
  }
}

async function trash(path) {
  const source = resolve(expand(path));
  const folder = join(homedir(), '.Trash');
  await fs.mkdir(folder, { recursive: true });
  const name = basename(source);
  const ext = extname(name);
  const stem = basename(name, ext);
  await fs.rename(source, join(folder, `${stem} ${randomUUID()}${ext}`));
}

function spawnPty(opts = {}) {
  let pty;
  try {
    pty = require('node-pty');
  } catch (cause) {
    if (cause.code !== 'MODULE_NOT_FOUND') throw cause;
    throw Object.assign(new Error('ENOSYS: node-pty tidak tersedia.'), { code: 'ENOSYS', cause });
  }
  const shell = process.env.SHELL || '/bin/zsh';
  assertCommand(shell);
  const terminal = pty.spawn(shell, ['-l'], {
    name: 'xterm-256color',
    cols: opts.cols ?? 80,
    rows: opts.rows ?? 24,
    cwd: opts.cwd == null ? homedir() : expand(opts.cwd),
    env: process.env,
  });
  return {
    onData: listener => { terminal.onData(listener); },
    onExit: listener => { terminal.onExit(({ exitCode }) => listener({ exitCode })); },
    async write(data) { terminal.write(data); },
    async resize(cols, rows) { terminal.resize(cols, rows); },
    async kill() { terminal.kill(); },
  };
}

/** @returns {Platform} */
export function createNodePlatform() {
  /** @returns {Promise<'granted'>} */
  const granted = async () => 'granted';
  const run = (cmd, args, opts) => collectProcess(spawnProcess, cmd, args, opts);
  return {
    kind: 'node',
    accessState: granted,
    requestAccess: granted,
    proc: { spawn: spawnProcess, run },
    fs: {
      readText: path => fs.readFile(expand(path), 'utf8'),
      writeText: (path, data) => fs.writeFile(expand(path), data, 'utf8'),
      appendText: (path, data) => fs.appendFile(expand(path), data, 'utf8'),
      list, exists,
      async mkdirp(path) { await fs.mkdir(expand(path), { recursive: true }); },
      trash,
      rename: (from, to) => fs.rename(expand(from), expand(to)),
      home: async () => homedir(),
    },
    pty: { spawn: spawnPty },
    app: {
      async notify() {},
      async setBadge() {},
      async openPath(path) {
        const cmd = process.platform === 'darwin' ? '/usr/bin/open' : '/usr/bin/xdg-open';
        const result = await run(cmd, [resolve(expand(path))]);
        if (result.code !== 0) throw new Error(result.stderr.trim() || 'File gagal dibuka.');
      },
    },
  };
}
