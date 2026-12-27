import { expect, test } from 'bun:test';
import { createServerConfig } from '../../src/core/dev-server/config.js';
import { detectServers, pickScript } from '../../src/core/dev-server/detect.js';
import { createDevServers, type DevServerOptions } from '../../src/core/dev-server/manager.js';
import { createServerLog, findServerUrl } from '../../src/core/dev-server/output.js';
import type { Platform } from '../../src/platform/contract.js';
import { createFakePlatform } from '../../src/platform/fake.js';

const pkg = (scripts: Record<string, string>, extra: object = {}) => JSON.stringify({ scripts, ...extra });
const fakeFiles = (files: Record<string, string>) => createFakePlatform({ home: '/home', files });

test('the script content decides between dev and start', () => {
  expect(pickScript([['start', 'next start'], ['dev', 'next dev']])?.[0]).toBe('dev');
  expect(pickScript([['start', 'nodemon index.js'], ['dev', 'tsc --watch']])?.[0]).toBe('start');
  expect(pickScript([['build', 'vite build'], ['start', 'react-scripts start'], ['test', 'vitest --watch']])?.[0]).toBe('start');
  expect(pickScript([['android', 'expo start --android'], ['start', 'expo start'], ['web', 'expo start --web']])?.[0]).toBe('start');
  expect(pickScript([['build', 'tsc'], ['test', 'jest']])).toBeNull();
});

test('frontend and backend subfolders use their own package manager, frontend first', async () => {
  const platform = fakeFiles({
    '/p/backend/package.json': pkg({ start: 'node dist/main.js', 'start:dev': 'nest start --watch' }),
    '/p/backend/yarn.lock': '',
    '/p/frontend/package.json': pkg({ dev: 'vite', preview: 'vite preview' }),
    '/p/frontend/pnpm-lock.yaml': '',
    '/p/frontend/node_modules/x/package.json': pkg({ dev: 'vite' }),
  });
  expect((await detectServers(platform, '/p')).map(({ dir, command, suggested }) => [dir, command, suggested])).toEqual([
    ['frontend', 'pnpm run dev', true],
    ['backend', 'yarn run start:dev', true],
  ]);
});

test('a monorepo root that runs everything is preselected alone, and its lock file covers its packages', async () => {
  const platform = fakeFiles({
    '/p/package.json': pkg({ dev: 'turbo dev' }),
    '/p/bun.lock': '',
    '/p/apps/web/package.json': pkg({ dev: 'next dev' }),
    '/p/packages/ui/package.json': pkg({ dev: 'tsup --watch' }),
  });
  expect((await detectServers(platform, '/p')).map(({ dir, command, suggested }) => [dir, command, suggested])).toEqual([
    ['apps/web', 'bun run dev', false],
    ['', 'bun run dev', true],
    ['packages/ui', 'bun run dev', false],
  ]);
});

test('confirmed commands are kept per folder and unsafe entries are dropped', async () => {
  const platform = fakeFiles({});
  const config = createServerConfig(() => platform);
  expect(await config.load('/a')).toEqual([]);
  await Promise.all([
    config.save('/a', [{ dir: 'web', command: 'npm run dev' }]),
    config.save('/b', [{ dir: '', command: 'bun run dev' }]),
  ]);
  expect(await createServerConfig(() => platform).load('/a')).toEqual([{ dir: 'web', command: 'npm run dev' }]);
  expect(await config.load('/b')).toEqual([{ dir: '', command: 'bun run dev' }]);
  await platform.fs.writeText('/home/.stasiunai/dev-servers.json', JSON.stringify({
    folders: { '/a': [{ dir: '../x', command: 'npm run dev' }, { dir: '', command: "npm 'x" }, { dir: '', command: 'npm start' }] },
  }));
  expect(await config.load('/a')).toEqual([{ dir: '', command: 'npm start' }]);
});

test('only the server\'s own local address is recognized', () => {
  expect(findServerUrl('  ➜  Local:   http://localhost:5173/')).toBe('http://localhost:5173/');
  expect(findServerUrl('Server listening on 0.0.0.0:3001')).toBe('http://localhost:3001/');
  expect(findServerUrl('API started on port 4000.')).toBe('http://localhost:4000/');
  expect(findServerUrl('ready on http://0.0.0.0:8000')).toBe('http://localhost:8000/');
  for (const line of [
    'Network: http://192.168.1.5:5173/', 'CORS origin: http://localhost:5173', 'Redis ready on port 6379',
    'Port 3000 is in use, using available port 3001', 'exp://192.168.1.5:8081', 'build took 3000 ms',
  ]) expect(findServerUrl(line)).toBe('');
});

test('log lines survive split chunks and lose terminal colors', () => {
  const seen: string[] = [];
  const log = createServerLog(line => seen.push(line));
  log.write('stdout', 'Local: http://localhost:\x1b[1m51');
  log.write('stderr', 'warn\r\n');
  log.write('stdout', '73\x1b[22m/\r');
  log.write('stdout', '\nnext');
  expect(seen).toEqual(['warn', 'Local: http://localhost:5173/']);
  expect(log.text()).toBe('warn\nLocal: http://localhost:5173/\nnext');
});

interface FakeProcess { args: string[]; cwd?: string; signals: string[]; print: (text: string) => void; exit: (code: number | null, signal?: string) => void }

function harness(options: Partial<DevServerOptions> & { ignoreTerm?: boolean } = {}) {
  const processes: FakeProcess[] = [];
  const base = fakeFiles({});
  const spawn: Platform['proc']['spawn'] = (cmd, args, opts) => {
    expect(cmd).toBe('/usr/bin/env');
    let output = (_: string) => {};
    let exit: FakeProcess['exit'] = () => {};
    const process: FakeProcess = { args, cwd: opts?.cwd, signals: [], print: text => output(text), exit: (code, signal) => exit(code, signal) };
    processes.push(process);
    return {
      pid: Promise.resolve(processes.length),
      onOutput: (event, listener) => { if (event === 'stdout') output = listener; },
      onExit: listener => { exit = (code, signal) => listener(code, signal ?? null); },
      onError: () => {},
      write: async () => {}, end: async () => {},
      kill: async (signal = 'SIGTERM') => {
        process.signals.push(signal);
        if (signal === 'SIGKILL' || !options.ignoreTerm) queueMicrotask(() => exit(null, signal));
      },
    };
  };
  const platform: Platform = { ...base, proc: { ...base.proc, spawn } };
  const opened: string[] = [];
  const failed: string[] = [];
  const servers = createDevServers({
    getPlatform: () => platform, graceMs: 20, openDelayMs: 20,
    onReady: (folder, url) => opened.push(`${folder} ${url}`),
    onFailed: (_, server) => failed.push(server.command), ...options,
  });
  return { servers, processes, opened, failed };
}
const web = { dir: 'web', command: 'npm run dev' };
const api = { dir: 'api', command: 'npm run start:dev' };

test('repeated clicks and other chats in the folder share one set of processes', async () => {
  const { servers, processes, opened } = harness();
  await Promise.all([servers.start('/p', [web, api]), servers.start('/p', [web, api])]);
  expect(processes.map(item => [item.cwd, item.args])).toEqual([
    ['/p/web', ['npm', 'run', 'dev']], ['/p/api', ['npm', 'run', 'start:dev']],
  ]);
  processes[1].print('listening on port 3000\n');
  expect(opened).toEqual([]);
  processes[0].print('Local: http://localhost:5173/\n');
  processes[0].print('Local: http://localhost:5174/\n');
  expect(opened).toEqual(['/p http://localhost:5173/']);
  expect(servers.list('/p').map(item => [item.status, item.url])).toEqual([
    ['running', 'http://localhost:5173/'], ['running', 'http://localhost:3000/'],
  ]);
  await servers.stopAll();
});

test('a later server opens when the first one never prints an address', async () => {
  const { servers, processes, opened } = harness();
  await servers.start('/p', [web, api]);
  processes[1].print('listening on port 3000\n');
  await Bun.sleep(40);
  expect(opened).toEqual(['/p http://localhost:3000/']);
  expect(servers.list('/p')[0].status).toBe('running');
  await servers.stopAll();
});

test('starting again after a crash only launches the missing server', async () => {
  const { servers, processes, failed } = harness();
  await servers.start('/p', [web, api]);
  processes[1].print('boom');
  processes[1].exit(1);
  expect(failed).toEqual(['npm run start:dev']);
  const [, crashed] = servers.list('/p');
  expect([crashed.status, servers.log('/p', crashed.id)]).toEqual(['failed', 'boom']);
  await servers.start('/p', [web, api]);
  expect(processes.map(item => item.cwd)).toEqual(['/p/web', '/p/api', '/p/api']);
  await servers.stopAll();
});

test('a server that ends by itself is reported even with exit code 0', async () => {
  const { servers, processes, failed } = harness();
  await servers.start('/p', [web]);
  processes[0].exit(0);
  expect([failed.length, servers.list('/p')[0].status]).toEqual([1, 'failed']);
});

test('stopping ends every process, opens nothing, and forces a stuck one', async () => {
  const { servers, processes, opened, failed } = harness({ ignoreTerm: true });
  await servers.start('/p', [web, api]);
  processes[1].print('listening on port 3000\n');
  await servers.stop('/p');
  expect(processes.map(item => item.signals)).toEqual([['SIGTERM', 'SIGKILL'], ['SIGTERM', 'SIGKILL']]);
  await Bun.sleep(30);
  expect([opened, failed, servers.isActive('/p')]).toEqual([[], [], false]);
});

test('restart waits for the old process, and switching folders can stop the previous one', async () => {
  const { servers, processes } = harness();
  await servers.start('/p', [web]);
  await servers.restart('/p', [web]);
  expect([processes.length, processes[0].signals]).toEqual([2, ['SIGTERM']]);
  await servers.start('/q', [web]);
  expect(servers.activeFolders()).toEqual(['/p', '/q']);
  await servers.start('/r', [web], { only: true });
  expect(servers.activeFolders()).toEqual(['/r']);
  await servers.stopAll();
  expect(servers.activeFolders()).toEqual([]);
});
