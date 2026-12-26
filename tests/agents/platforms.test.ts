import { expect, spyOn, test } from 'bun:test';
import { symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import process from 'node:process';
import { buildApp } from '../../dev/build.js';
import { startBridge } from '../../dev/bridge.js';
import { createBridgePlatform, createPlatform } from '../../src/platform/bridge.js';
import { createNodePlatform } from '../../src/platform/node.js';
import { must } from '../platform/mock.js';
import { inTemp } from '../temp.js';
import { memoryTransport } from './bridge-transport.js';

test('Node platform runs without shell, collects output, and handles stdin and timeout', async () => {
  const node = createNodePlatform();
  expect(await node.requestAccess()).toBe('granted');
  expect(() => node.proc.spawn('bun', [])).toThrow();
  const result = await node.proc.run(process.execPath, ['-e', `
    const text = await new Response(Bun.stdin.stream()).text();
    process.stdout.write(text);
    process.stderr.write('error stream');
    process.exitCode = 7;
  `], { input: 'é 😀 $(pwd)' });
  expect(result).toEqual({ stdout: 'é 😀 $(pwd)', stderr: 'error stream', code: 7, signal: null, truncated: false });
  const timeout = await node.proc.run(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { timeout: 100 });
  expect(timeout.signal).toBe('SIGKILL');
});

test('Node fs shapes and errors match the platform contract', async () => {
  const node = createNodePlatform();
  await inTemp(async cwd => {
    const directory = join(cwd, 'folder');
    const file = join(directory, 'file');
    await node.fs.mkdirp(directory);
    await node.fs.writeText(file, 'a');
    await node.fs.appendText(file, 'b');
    expect(await node.fs.readText(file)).toBe('ab');
    await symlink(file, join(directory, 'link'));
    expect(await node.fs.list(directory)).toEqual([
      { name: 'file', isFile: true, isDirectory: false, isSymbolicLink: false },
      { name: 'link', isFile: false, isDirectory: false, isSymbolicLink: true },
    ]);
    await node.fs.rename(file, join(cwd, 'moved'));
    expect(await node.fs.exists(file)).toBe(false);
    expect(await node.fs.exists(join(directory, 'link'))).toBe(true);
    await expect(node.fs.readText(file)).rejects.toMatchObject({ code: 'ENOENT' });
  });
});

test('bridge serves project files and streams process RPC with a loopback token', async () => {
  await inTemp(async cwd => {
    await writeFile(join(cwd, 'index.html'), '<!doctype html><title>Test</title>');
    await writeFile(join(cwd, 'app.js'), 'export const ready = true;');
    await writeFile(join(cwd, '.private'), 'test-only fixture');
    const transport = memoryTransport();
    const { server, url, token } = await startBridge({ root: cwd, serve: options => {
      expect(options.hostname).toBe('127.0.0.1');
      expect(options.port).toBe(0);
      return transport.serve(options);
    } });
    try {
      const index = must(await transport.fetch(url), 'index response');
      expect(await index.text()).toContain('<title>Test</title>');
      expect(index.headers.get('Referrer-Policy')).toBe('no-referrer');
      const setCookie = must(index.headers.get('Set-Cookie'), 'Set-Cookie header');
      expect(setCookie).toContain('HttpOnly; SameSite=Strict');
      expect(setCookie).not.toContain(token);
      const headers = { Cookie: setCookie.split(';', 1)[0] };
      const status = async (target: string | URL, extra: Record<string, string> = {}, method?: string) =>
        must(await transport.fetch(target, extra, method), `${method ?? 'GET'} ${target}`).status;
      for (const method of ['GET', 'HEAD']) {
        expect(await status('/', {}, method)).toBe(403);
        expect(await status('/app.js', {}, method)).toBe(403);
        expect(await status('/app.js?token=invalid', headers, method)).toBe(403);
        expect(await status('/app.js', headers, method)).toBe(200);
        expect(await status(url, {}, method)).toBe(200);
      }
      expect(await must(await transport.fetch('/app.js', headers), 'GET /app.js').text()).toContain('export');
      expect(await must(await transport.fetch('/app.js', headers, 'HEAD'), 'HEAD /app.js').text()).toBe('');
      expect(await status('/.private', headers)).toBe(404);
      expect(await status(url, { Host: 'localhost:31999' })).toBe(403);
      expect(await status('/ws', headers)).toBe(403);
      expect(await status('/ws?token=invalid')).toBe(403);
      const ws = new URL(url);
      ws.pathname = '/ws';
      expect(await status(ws, { Origin: 'https://example.test' })).toBe(403);

      const bridge = createBridgePlatform({ url, WebSocket: transport.WebSocket });
      expect(await bridge.accessState()).toBe('granted');
      expect(await bridge.fs.readText(join(cwd, 'index.html'))).toContain('<title>Test</title>');
      await expect(bridge.fs.readText(join(cwd, 'missing'))).rejects.toMatchObject({ code: 'ENOENT' });
      expect((await bridge.proc.run(process.execPath, ['-e', 'console.log("run")'])).stdout).toBe('run\n');

      const handle = bridge.proc.spawn(process.execPath, ['-e', `
        const text = await new Response(Bun.stdin.stream()).text();
        console.log(text);
        console.error('stderr');
      `]);
      let stdout = '';
      let stderr = '';
      handle.onOutput('stdout', chunk => { stdout += chunk; });
      handle.onOutput('stderr', chunk => { stderr += chunk; });
      const exit = new Promise((done, fail) => {
        handle.onExit((code, signal) => done({ code, signal }));
        handle.onError(fail);
      });
      expect(await handle.pid).toBeGreaterThan(0);
      await handle.write('bridge');
      await handle.end();
      expect(await exit).toEqual({ code: 0, signal: null });
      expect(stdout).toBe('bridge\n');
      expect(stderr).toBe('stderr\n');

      const running = bridge.proc.spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)']);
      expect(await running.pid).toBeGreaterThan(0);
      const finished = new Promise((done, fail) => {
        running.onExit((code, signal) => done({ code, signal }));
        running.onError(fail);
      });
      await running.kill('SIGKILL');
      expect(await finished).toEqual({ code: null, signal: 'SIGKILL' });
    } finally {
      await server.stop(true);
    }
  });
});

test('bridge serves the compiled entry and local assets after token authentication', async () => {
  await inTemp(async cwd => {
    const root = await buildApp({ outdir: join(cwd, 'dist') });
    const transport = memoryTransport();
    const { url, server } = await startBridge({ root, serve: transport.serve });
    try {
      const index = must(await transport.fetch(url), 'index response');
      const html = await index.text();
      expect(index.status).toBe(200);
      expect(html).toContain('claude-artifacts-manifest');
      const script = must(html.match(/<script type="module"[^>]* src="(\.[^"]+\.js)"/)?.[1], 'script src');
      const css = must(html.match(/<link rel="stylesheet"[^>]* href="(\.[^"]+\.css)"/)?.[1], 'css href');
      const headers = { Cookie: must(index.headers.get('Set-Cookie'), 'Set-Cookie header').split(';', 1)[0] };
      const assets = [
        script, css,
        './assets/@xterm/xterm/css/xterm.css',
        './assets/@xterm/addon-fit/lib/addon-fit.js',
        './assets/codemirror/mode/htmlmixed/htmlmixed.js',
        './assets/katex/katex.min.js',
        './assets/mermaid/mermaid.min.js',
        './assets/pdfjs-dist/pdf.min.mjs',
        './assets/pdfjs-dist/pdf.worker.min.mjs',
        './docs/reference/cli-samples/claude-turn1.jsonl',
      ];
      for (const asset of assets) {
        const pathname = new URL(asset, url).pathname;
        expect(must(await transport.fetch(pathname, headers, 'HEAD'), asset).status).toBe(200);
      }
      expect(must(await transport.fetch(new URL(script, url).pathname), 'unauthenticated script').status).toBe(403);
      expect(must(await transport.fetch('/src/app.js', headers), 'source app.js').status).toBe(404);
    } finally {
      await server.stop(true);
    }
  });
});

test('bridge initialization rejects a bad token or an unresponsive connection', async () => {
  const transport = memoryTransport();
  const { server, url } = await startBridge({ serve: transport.serve });
  try {
    await expect(createPlatform({ url, token: 'bad', WebSocket: transport.WebSocket }))
      .rejects.toMatchObject({ code: 'ECONNRESET' });
    let closed = false;
    class SilentSocket extends EventTarget {
      static readonly CONNECTING = 0;
      static readonly OPEN = 1;
      static readonly CLOSING = 2;
      static readonly CLOSED = 3;
      close() { closed = true; this.dispatchEvent(new Event('close')); }
    }
    await expect(createPlatform({ url, WebSocket: SilentSocket as unknown as typeof WebSocket, timeout: 10 }))
      .rejects.toMatchObject({ code: 'ETIMEDOUT' });
    expect(closed).toBe(true);
  } finally {
    server.stop();
  }
});

test('the bridge unregisters its pagehide handler when its socket closes', () => {
  const add = spyOn(globalThis, 'addEventListener');
  const remove = spyOn(globalThis, 'removeEventListener');
  let socket: EventTarget | undefined;
  class Socket extends EventTarget {
    static readonly CONNECTING = 0;
    static readonly OPEN = 1;
    static readonly CLOSING = 2;
    static readonly CLOSED = 3;
    constructor() { super(); socket = this; }
  }
  try {
    createBridgePlatform({ url: 'http://127.0.0.1:31999/?token=fixture', WebSocket: Socket as unknown as typeof WebSocket });
    const [, handler] = must(add.mock.calls.find(([event]) => event === 'pagehide'), 'pagehide listener');
    must(socket, 'socket').dispatchEvent(new Event('close'));
    expect(remove).toHaveBeenCalledWith('pagehide', handler);
  } finally {
    add.mockRestore();
    remove.mockRestore();
  }
});
