import { expect, test } from 'bun:test';
import { createDiscardFlow } from '../../src/ui/panel-discard.js';
import type { GitStatusEntry } from '../../src/core/git.js';
import { mockExecResult, mockPlatform } from '../platform/mock.js';
import { requireAll, requireElement, waitFor, withDOM } from './dom-fixture.js';

const entries: GitStatusEntry[] = ['a.txt', 'b.txt'].map(path => ({ path, x: '?', y: '?', kind: 'untracked' }));

function setup(root: HTMLElement, onTrash: (path: string) => void) {
  const finished: string[] = [];
  const platform = mockPlatform({
    proc: { async run(_cmd, args) { return mockExecResult({ stdout: `${args.at(-1)}\0` }); } },
    fs: { async trash(path) { onTrash(path); } },
  });
  let busy = false;
  const flow = createDiscardFlow(root, {
    getPlatform: () => platform,
    getCwd: () => '/tmp/proj',
    isBusy: () => busy,
    setBusy: value => { busy = value; },
    onFinished: async (_cwd, error) => { finished.push(error); },
  });
  flow.open(entries, true);
  return { finished, confirm: () => requireElement(root, '.ui-btn-danger').dispatchEvent(new Event('click')) };
}

test('closes the dialog after every file is discarded', () => withDOM(async root => {
  const trashed: string[] = [];
  const { finished, confirm } = setup(root, path => { trashed.push(path); });
  confirm();
  await waitFor(() => finished.length, 1);
  expect(finished).toEqual(['']);
  expect(trashed).toHaveLength(2);
  expect(requireElement(root, '.panel-confirm-dialog').open).toBeFalsy();
}));

test('keeps the dialog open and names the files that failed', () => withDOM(async root => {
  const { finished, confirm } = setup(root, path => { if (path.endsWith('b.txt')) throw new Error('ditolak'); });
  confirm();
  await waitFor(() => finished.length, 1);
  expect(finished[0]).toBe('1 dari 2 file dibatalkan. 1 file gagal.');
  expect(requireElement(root, '.panel-confirm-dialog').open).toBe(true);
  expect(requireAll(root, 'li').map(item => item.textContent)).toEqual(['b.txt: ditolak']);
}));

test('the stop button leaves the remaining files alone', () => withDOM(async root => {
  const trashed: string[] = [];
  const { finished, confirm } = setup(root, path => {
    trashed.push(path);
    requireElement(root, '.panel-discard-stop').dispatchEvent(new Event('click'));
  });
  confirm();
  await waitFor(() => finished.length, 1);
  expect(trashed).toHaveLength(1);
  expect(finished[0]).toBe('1 dari 2 file dibatalkan. Dihentikan; 1 file tidak diubah.');
}));

test('counts staged new files in Trash confirmation and forwards rename origPath', () => withDOM(async root => {
  const calls: string[][] = [];
  const trashed: string[] = [];
  const finished: string[] = [];
  const platform = mockPlatform({
    proc: {
      async run(_cmd, args) {
        calls.push(args);
        if (args.includes('ls-files')) return mockExecResult({ stdout: `${args.at(-1)}\0` });
        if (args.includes('status')) {
          const target = args.at(-1);
          return mockExecResult({ stdout: target === 'baru.txt' ? '?? baru.txt\0' : '' });
        }
        return mockExecResult({ stdout: '' });
      },
    },
    fs: { async trash(path) { trashed.push(path); } },
  });
  let busy = false;
  const flow = createDiscardFlow(root, {
    getPlatform: () => platform,
    getCwd: () => '/tmp/proj',
    isBusy: () => busy,
    setBusy: value => { busy = value; },
    onFinished: async (_cwd, error) => { finished.push(error); },
  });

  const mixed: GitStatusEntry[] = [
    { path: 'baru.txt', x: 'A', y: ' ', kind: 'added' },
    { path: 'untracked.txt', x: '?', y: '?', kind: 'untracked' },
    { path: 'z.txt', x: 'R', y: ' ', kind: 'renamed', origPath: 'a.txt' },
  ];
  flow.open(mixed, true);
  expect(requireElement(root, '.dialog-body').textContent).toContain('3 file');
  expect(requireElement(root, '.dialog-body').textContent).toContain('2 file akan dipindah ke Sampah');

  // Single staged-new file warns it will be moved to Trash.
  flow.open([mixed[0]], false);
  expect(requireElement(root, '.dialog-body').textContent).toContain('Sampah');
  expect(requireElement(root, '.dialog-body').textContent).toContain('baru.txt');

  // Confirming rename + staged-new restores both rename paths and unstages staged-new before Trash.
  flow.open(mixed, true);
  requireElement(root, '.ui-btn-danger').dispatchEvent(new Event('click'));
  await waitFor(() => finished.length, 1);
  expect(finished).toEqual(['']);
  expect(calls.some(args => args.includes('restore') && args.includes('z.txt') && args.includes('a.txt'))).toBe(true);
  expect(calls.some(args => args.includes('restore') && args.includes('--staged') && args.includes('baru.txt'))).toBe(true);
  expect(trashed.map(p => p.split('/').pop())).toEqual(['baru.txt', 'untracked.txt']);
}));
