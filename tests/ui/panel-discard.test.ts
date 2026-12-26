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
  return { finished, confirm: () => requireElement(root, '.btn-primary').dispatchEvent(new Event('click')) };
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
