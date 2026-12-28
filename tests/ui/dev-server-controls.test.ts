import { expect, test } from 'bun:test';
import type { Platform, ProcessHandle } from '../../src/platform/contract.js';
import { createFakePlatform } from '../../src/platform/fake.js';
import { createDevServerControls, serverFolder } from '../../src/ui/dev-server-controls.js';
import type { PageErrors } from '../../src/core/dev-server/fix-prompt.js';
import type { PopoverMenuItem } from '../../src/ui/popover.js';
import { requireElement, waitFor, withDOM, type TestElement } from './dom-fixture.js';

const until = (ready: () => unknown) => waitFor(() => Boolean(ready()), true);

interface FakeServer { cwd?: string; args: readonly string[]; print: (text: string) => void; exit: (code: number) => void }

// Controls live as long as the app and follow the language, so they are emptied while their DOM still exists.
const mounted: (() => void)[] = [];
const withControls = (run: (root: TestElement) => Promise<void>) => withDOM(async root => {
  try { await run(root); } finally { for (const release of mounted.splice(0)) release(); }
});

function mount(root: TestElement, folder: string, files: Record<string, string>, getPageErrors?: () => Promise<PageErrors | null>) {
  const base = createFakePlatform({ home: '/home', files });
  const processes: FakeServer[] = [];
  const spawn: Platform['proc']['spawn'] = (_, args, options) => {
    let print = (_text: string) => {};
    let exit = (_code: number | null) => {};
    processes.push({ cwd: options?.cwd, args, print: text => print(text), exit: code => exit(code) });
    return {
      pid: Promise.resolve(1),
      onOutput: (stream, listener) => { if (stream === 'stdout') print = listener; },
      onExit: listener => { exit = code => listener(code, null); },
      onError: () => {}, write: async () => {}, end: async () => {},
      kill: async () => { queueMicrotask(() => exit(0)); },
    } satisfies ProcessHandle;
  };
  const platform: Platform = { ...base, proc: { ...base.proc, spawn } };
  const state = { folder, expoPorts: [] as number[], opened: [] as string[], toasts: [] as string[], action: null as { label?: string; run?: () => void } | null, drafts: [] as string[], accepts: true, menu: [] as PopoverMenuItem[] };
  const controls = createDevServerControls({
    host: root, getPlatform: () => platform, getFolder: () => state.folder,
    openMenu: ({ items }) => { state.menu = items; },
    toast: (message, options) => {
      state.toasts.push(message);
      state.action = { label: options?.actionLabel, run: options?.onAction ?? undefined };
    },
    fillDraft: text => { if (state.accepts) state.drafts.push(text); return state.accepts; },
    openBrowser: url => { state.opened.push(url); },
    openExpo: port => state.expoPorts.push(port),
    getPageErrors,
    timing: { graceMs: 20, openDelayMs: 20 },
  });
  mounted.push(() => { state.folder = ''; controls.render(); });
  root.append(controls.bar, controls.indicator);
  const click = (selector: string) => requireElement(root, selector).dispatchEvent(new Event('click'));
  const dialog = (name: string) => requireElement(root, name) as TestElement & { close: () => void };
  const submit = () => dialog('.dev-server-edit').querySelector('form')?.dispatchEvent(new Event('submit', { cancelable: true }));
  const pick = (label: string) => state.menu.find(item => item.label === label)?.onSelect?.();
  const chips = () => requireElement(root, '.dev-server-chips').children;
  return { controls, state, processes, platform, click, dialog, submit, pick, chips };
}

const pkg = (dev: string) => JSON.stringify({ scripts: { dev } });
const files = { '/p/web/package.json': pkg('vite'), '/p/api/package.json': pkg('nodemon index.js'), '/q/package.json': pkg('vite') };

test('the first run confirms the commands, later runs start with one click', () => withControls(async root => {
  const { state, processes, click, dialog, submit, pick, chips, platform, controls } = mount(root, '/p', files);
  click('.dev-server-run');
  click('.dev-server-run');
  await until(() => dialog('.dev-server-edit').open);
  expect(processes).toHaveLength(0);
  submit();
  await until(() => processes.length === 2);
  expect(processes.map(item => item.cwd)).toEqual(['/p/web', '/p/api']);
  expect(await platform.fs.readText('/home/.stasiunai/dev-servers.json')).toContain('npm run dev');

  processes[0].print('Local: http://localhost:5173/\n');
  expect(state.opened).toEqual(['http://localhost:5173/']);
  expect(chips()[0].textContent).toBe('web · localhost:5173');
  expect(controls.indicator.textContent).toBe('localhost:5173 +1');
  await until(() => requireElement(root, '.dev-server-run').hidden);

  // Unrelated chat updates keep the same elements, and with them the keyboard focus.
  const chip = chips()[0];
  controls.render();
  expect(chips()[0]).toBe(chip);

  click('.dev-server-menu');
  pick('Hentikan');
  await until(() => controls.indicator.hidden);
  click('.dev-server-run');
  await until(() => processes.length === 4);
  expect(dialog('.dev-server-edit').open).toBe(false);
  click('.dev-server-menu');
  pick('Hentikan semua');
  await until(() => controls.indicator.hidden);
}));

test('an empty or dismissed confirmation starts nothing', () => withControls(async root => {
  const { processes, click, dialog, submit } = mount(root, '/empty', { '/empty/readme.md': '' });
  click('.dev-server-run');
  await until(() => dialog('.dev-server-edit').open);
  submit();
  expect(dialog('.dev-server-edit').open).toBe(true);
  expect(requireElement(dialog('.dev-server-edit'), '.panel-status-msg').textContent).toBe('Isi perintah yang dicentang.');
  dialog('.dev-server-edit').close();
  await until(() => requireElement(root, '.dev-server-run').getAttribute('aria-busy') === 'false');
  expect(processes).toHaveLength(0);
}));

test('another folder asks first, and its server never takes over the Browser', () => withControls(async root => {
  const { state, processes, click, dialog, submit, controls, pick } = mount(root, '/q', files);
  click('.dev-server-run');
  await until(() => dialog('.dev-server-edit').open);
  submit();
  await until(() => processes.length === 1);

  state.folder = '/p';
  controls.render();
  processes[0].print('Local: http://localhost:3000/\n');
  expect(state.opened).toEqual([]);
  expect(controls.indicator.textContent).toBe('q · localhost:3000');

  click('.dev-server-run');
  await until(() => dialog('.dev-server-edit').open);
  submit();
  await until(() => dialog('.dev-server-conflict').open);
  requireElement(dialog('.dev-server-conflict'), '.btn-secondary').dispatchEvent(new Event('click'));
  await until(() => requireElement(root, '.dev-server-run').getAttribute('aria-busy') === 'false');
  expect(processes).toHaveLength(1);

  click('.dev-server-run');
  await until(() => dialog('.dev-server-conflict').open);
  requireElement(dialog('.dev-server-conflict'), '.btn-primary').dispatchEvent(new Event('click'));
  await until(() => processes.length === 3);
  processes[1].print('Local: http://localhost:5173/\n');
  expect(controls.indicator.textContent).toBe('localhost:5173 +1');
  click('.dev-server-indicator');
  pick('Hentikan');
  await until(() => controls.indicator.hidden);
}));

test('a crash is reported and its output is shown as plain text', () => withControls(async root => {
  const { state, processes, click, dialog, submit, chips } = mount(root, '/q', files);
  click('.dev-server-run');
  await until(() => dialog('.dev-server-edit').open);
  submit();
  await until(() => processes.length === 1);
  processes[0].print('<img src=x> boom\n');
  processes[0].exit(1);
  expect(state.toasts).toEqual(['Server q berhenti sendiri.']);
  chips()[0].dispatchEvent(new Event('click'));
  const log = dialog('.dev-server-log');
  expect(log.open).toBe(true);
  expect(requireElement(log, '.dev-server-log-output').textContent).toContain('<img src=x> boom');
  expect(requireElement(log, '.dev-server-log-output').children).toHaveLength(0);
  log.close();
}));

test('a stopped server is handed to the agent as a draft of the active chat', () => withControls(async root => {
  const { state, processes, click, dialog, submit, chips, controls } = mount(root, '/p', files);
  click('.dev-server-run');
  await until(() => dialog('.dev-server-edit').open);
  submit();
  await until(() => processes.length === 2);
  expect(requireElement(root, '.dev-server-fix').hidden).toBe(true);
  processes[1].print('Cannot find module express\n');
  processes[1].exit(0);
  expect(requireElement(root, '.dev-server-fix').hidden).toBe(false);
  expect(state.drafts).toEqual([]);

  expect(state.action?.label).toBe('Minta agen perbaiki');
  state.action?.run?.();
  click('.dev-server-fix');
  expect(state.drafts).toHaveLength(2);
  for (const part of ['Server: api', 'Folder: /p/api', 'Perintah: npm run dev', 'Cannot find module express']) {
    expect(state.drafts[0]).toContain(part);
  }
  expect(state.drafts[1]).toBe(state.drafts[0]);

  // A running server that prints errors is sent from its log.
  processes[0].print('Build failed\n');
  chips()[0].dispatchEvent(new Event('click'));
  const log = dialog('.dev-server-log');
  requireElement(log, '.btn-primary').dispatchEvent(new Event('click'));
  await until(() => state.drafts.length === 3);
  expect(log.open).toBe(false);
  expect(state.drafts[2]).toContain('Build failed');

  state.accepts = false;
  click('.dev-server-fix');
  expect(state.toasts.at(-1)).toBe('Prompt belum bisa dimasukkan ke chat ini.');

  // Another folder's chat only gets the log, without the button.
  state.accepts = true;
  state.folder = '/q';
  controls.render();
  processes[0].exit(1);
  expect(state.action?.label).toBe('Lihat log');
  state.action?.run?.();
  expect([log.open, requireElement(log, '.btn-primary').hidden, state.drafts.length]).toEqual([true, true, 3]);
  log.close();
}));

test('the draft includes the console errors of the page, unless another chat was opened meanwhile', () => withControls(async root => {
  let page = Promise.withResolvers<PageErrors | null>();
  const { state, processes, click, dialog, submit } = mount(root, '/q', files, () => page.promise);
  click('.dev-server-run');
  await until(() => dialog('.dev-server-edit').open);
  submit();
  await until(() => processes.length === 1);
  processes[0].print('boom\n');
  processes[0].exit(1);
  click('.dev-server-fix');
  page.resolve({ url: 'http://localhost:3000/', errors: '[error] x is not defined' });
  await until(() => state.drafts.length === 1);
  expect(state.drafts[0]).toContain('boom');
  expect(state.drafts[0]).toContain('[error] x is not defined');

  // A failed read still hands over the server log.
  page = Promise.withResolvers();
  click('.dev-server-fix');
  page.reject(new Error('gone'));
  await until(() => state.drafts.length === 2);
  expect(state.drafts[1]).not.toContain('console-errors');

  page = Promise.withResolvers();
  click('.dev-server-fix');
  state.folder = '/p';
  page.resolve(null);
  await Bun.sleep(5);
  expect(state.drafts).toHaveLength(2);
}));

test('remote chats, missing worktrees, and the home folder have no servers', () => {
  expect(serverFolder({ cwd: '~/code/app' }, '/home')).toBe('/home/code/app');
  expect(serverFolder({ cwd: '/home' }, '/home')).toBe('');
  expect(serverFolder({ cwd: '/p', remote: true }, '/home')).toBe('');
  expect(serverFolder({ cwd: '/p', worktreeMissing: true }, '/home')).toBe('');
  expect(serverFolder({ cwd: '/p' }, '')).toBe('');
  expect(serverFolder(null, '/home')).toBe('');
});

test('Expo QR and phone frame follow the active server and folder', () => withControls(async root => {
  const { controls, state, processes, click, dialog, submit, platform } = mount(root, '/p', {
    '/p/apps/mobile/package.json': JSON.stringify({ dependencies: { expo: '~52', 'react-native-web': '*' }, scripts: { start: 'expo start' } }),
  });
  platform.proc.run = async () => { throw new Error('offline'); };
  click('.dev-server-run');
  await until(() => dialog('.dev-server-edit').open);
  submit();
  await until(() => processes.length === 1);
  processes[0].print('Waiting on http://localhost:8082\n');
  click('.expo-qr');
  await until(() => dialog('.dev-server-expo').textContent.includes('Alamat LAN tidak ditemukan'));
  expect(requireElement(root, '.dev-server-expo').querySelector('img')?.hidden).toBe(true);
  dialog('.dev-server-expo').close();
  processes[0].print('Metro waiting on exp://192.168.1.');
  processes[0].print('12:8082\n');
  click('.expo-qr');
  await until(() => dialog('.dev-server-expo').textContent.includes('exp://192.168.1.12:8082'));
  expect(requireElement(root, '.dev-server-expo').querySelector('img')?.src).toStartWith('data:image/svg+xml');
  dialog('.dev-server-expo').close();
  click('.expo-phone');
  expect(controls.bar.dataset.phoneOrigin).toBe('http://localhost:8082');
  state.folder = '/q';
  controls.render();
  expect(controls.bar.dataset.phoneOrigin).toBe('');
  expect(root.querySelector('.expo-qr')).toBeNull();
  state.folder = '/p';
  controls.render();
  processes[0].exit(1);
  expect(root.querySelector('.expo-qr')).toBeNull();
}));

test('an Expo Go address opens only its loopback web preview and survives a saved restart', () => withControls(async root => {
  const { state, processes, click, dialog, submit, pick } = mount(root, '/p', {
    '/p/package.json': JSON.stringify({ dependencies: { expo: '*', 'react-native-web': '*' }, scripts: { start: 'expo start' } }),
  });
  click('.dev-server-run');
  await until(() => dialog('.dev-server-edit').open);
  submit();
  await until(() => processes.length === 1);
  processes[0].print('Metro waiting on exp://10.0.0.3:8084\n');
  expect(state.opened).toEqual(['http://localhost:8084/']);
  processes[0].print('Metro waiting on exp://10.0.0.3:8084\n');
  expect(state.expoPorts).toEqual([8084]);
  click('.dev-server-menu');
  pick('Mulai ulang');
  await until(() => processes.length === 2);
  processes[1].print('Metro waiting on exp://10.0.0.3:8090\n');
  click('.expo-qr');
  await until(() => dialog('.dev-server-expo').textContent.includes('exp://10.0.0.3:8090'));
  expect(state.opened.at(-1)).toBe('http://localhost:8090/');
  expect(state.expoPorts).toEqual([8084, 8090]);
  processes[1].exit(1);
  expect(dialog('.dev-server-expo').open).toBe(false);
}));

test('native-only Expo projects hide phone frame and do not open manifest JSON in Browser', () => withControls(async root => {
  const { state, processes, click, dialog, submit } = mount(root, '/p', {
    '/p/package.json': JSON.stringify({ dependencies: { expo: '~58' }, scripts: { start: 'expo start' } }),
    '/p/app.json': JSON.stringify({ expo: { platforms: ['android'] } }),
  });
  click('.dev-server-run');
  await until(() => dialog('.dev-server-edit').open);
  submit();
  await until(() => processes.length === 1);
  processes[0].print('Metro waiting on exp://10.0.0.3:8081\n');
  expect(state.opened).toEqual([]);
  expect(state.expoPorts).toEqual([8081]);
  expect(root.querySelector('.expo-qr')).not.toBeNull();
  expect(root.querySelector('.expo-phone')).toBeNull();
}));
