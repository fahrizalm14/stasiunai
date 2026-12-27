import { expect, test } from 'bun:test';
import type { Platform, ProcessHandle } from '../../src/platform/contract.js';
import { createFakePlatform } from '../../src/platform/fake.js';
import { createDevServerControls, serverFolder } from '../../src/ui/dev-server-controls.js';
import type { PopoverMenuItem } from '../../src/ui/popover.js';
import { requireElement, waitFor, withDOM, type TestElement } from './dom-fixture.js';

const until = (ready: () => unknown) => waitFor(() => Boolean(ready()), true);

interface FakeServer { cwd?: string; args: readonly string[]; print: (text: string) => void; exit: (code: number) => void }

function mount(root: TestElement, folder: string, files: Record<string, string>) {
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
  const state = { folder, opened: [] as string[], toasts: [] as string[], menu: [] as PopoverMenuItem[] };
  const controls = createDevServerControls({
    host: root, getPlatform: () => platform, getFolder: () => state.folder,
    openMenu: ({ items }) => { state.menu = items; },
    toast: message => { state.toasts.push(message); }, openBrowser: url => { state.opened.push(url); },
    timing: { graceMs: 20, openDelayMs: 20 },
  });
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

test('the first run confirms the commands, later runs start with one click', () => withDOM(async root => {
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

test('an empty or dismissed confirmation starts nothing', () => withDOM(async root => {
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

test('another folder asks first, and its server never takes over the Browser', () => withDOM(async root => {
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

test('a crash is reported and its output is shown as plain text', () => withDOM(async root => {
  const { state, processes, click, dialog, submit, chips } = mount(root, '/q', files);
  click('.dev-server-run');
  await until(() => dialog('.dev-server-edit').open);
  submit();
  await until(() => processes.length === 1);
  processes[0].print('<img src=x> boom\n');
  processes[0].exit(1);
  expect(state.toasts).toEqual(['Server q berhenti karena galat.']);
  chips()[0].dispatchEvent(new Event('click'));
  const log = dialog('.dev-server-log');
  expect(log.open).toBe(true);
  expect(requireElement(log, '.dev-server-log-output').textContent).toContain('<img src=x> boom');
  expect(requireElement(log, '.dev-server-log-output').children).toHaveLength(0);
  log.close();
}));

test('remote chats, missing worktrees, and the home folder have no servers', () => {
  expect(serverFolder({ cwd: '~/code/app' }, '/home')).toBe('/home/code/app');
  expect(serverFolder({ cwd: '/home' }, '/home')).toBe('');
  expect(serverFolder({ cwd: '/p', remote: true }, '/home')).toBe('');
  expect(serverFolder({ cwd: '/p', worktreeMissing: true }, '/home')).toBe('');
  expect(serverFolder({ cwd: '/p' }, '')).toBe('');
  expect(serverFolder(null, '/home')).toBe('');
});
