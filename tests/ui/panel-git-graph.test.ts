import { expect, test } from 'bun:test';
import { requireAll, requireElement, withDOM } from './dom-fixture.js';
import { makePartialPlatform } from './editor-platform-fixture.js';
import { createGitGraphTab } from '../../src/ui/panel-git-graph.js';
import type { ExecResult } from '../../src/platform/contract.js';

const FS = '\x1f';
const RS = '\x1e';
const HASH_A = 'aaaaaaa1111111111111111111111111111111111';
const HASH_B = 'bbbbbbb2222222222222222222222222222222222';

// Fake platform: answers only the git commands the Git Graph tab runs.
function fakePlatform() {
  const calls: string[][] = [];
  const base = makePartialPlatform();
  const platform = makePartialPlatform({
    kind: 'bridge',
    fs: { ...base.fs, home: async () => '/home/tester' },
    proc: {
      ...base.proc,
      run: async (_bin: string, args: string[]): Promise<ExecResult> => {
        calls.push(args);
        const cmd = args.find(arg => ['log', 'show', 'diff', 'diff-tree'].includes(arg));
        if (cmd === 'log') {
          return { code: 0, stderr: '', signal: null, truncated: false, stdout: [
            `${HASH_A}${FS}${HASH_B}${FS}HEAD -> main${FS}Ana${FS}2026-12-18T10:00:00+07:00${FS}Ubah tampilan${RS}`,
            `\n${HASH_B}${FS}${FS}origin/main${FS}Budi${FS}2026-12-17T09:00:00+07:00${FS}Awal mula${RS}`,
          ].join('') };
        }
        if (cmd === 'show') {
          return { code: 0, stderr: '', signal: null, truncated: false, stdout: `${HASH_A}${FS}${HASH_B}${FS}HEAD -> main${FS}Ana${FS}2026-12-18T10:00:00+07:00${FS}Ubah tampilan\n\nDetail lengkap\n` };
        }
        return { code: 0, stderr: '', signal: null, truncated: false, stdout: 'M\0src/a.js\0A\0docs/b.md\0' };
      },
    },
  });
  return { calls, platform };
}

test('git graph lists commits, and clicking a row shows its message and changed files', () => withDOM(async root => {
  const view = document.createElement('div');
  root.append(view);
  const { calls, platform } = fakePlatform();
  const tab = createGitGraphTab(view, { getPlatform: () => platform });
  tab.render({ id: 'chat-1', cwd: '/home/tester/proj' });

  await waitFor(() => view.querySelectorAll('.git-graph-row').length, 2);
  const rows = requireAll(view, '.git-graph-row');
  expect(requireElement(rows[0], '.git-graph-hash').textContent).toBe('aaaaaaa');
  expect(requireElement(rows[0], '.git-graph-subject').textContent).toBe('Ubah tampilan');

  rows[0].dispatchEvent(new Event('click'));
  await waitFor(() => view.querySelector('.git-graph-detail-title')?.textContent, 'Ubah tampilan');
  const detail = requireElement(view, '.git-graph-detail');
  expect(detail.hidden).toBe(false);
  expect(requireElement(detail, '.git-graph-message').textContent).toContain('Detail lengkap');
  expect(requireElement(detail, '.git-graph-files').children).toHaveLength(2);
  expect(requireElement(detail, '.git-graph-file-path').textContent).toBe('src/a.js');
  expect(calls.some(args => args.includes('show'))).toBe(true);
}));

test('a folder that is not a Git repo shows a message instead of an empty list', () => withDOM(async root => {
  const view = document.createElement('div');
  root.append(view);
  const { platform } = fakePlatform();
  platform.proc.run = async () => ({ code: 128, stdout: '', stderr: 'fatal: not a git repository', signal: null, truncated: false });
  const tab = createGitGraphTab(view, { getPlatform: () => platform });
  tab.render({ id: 'chat-2', cwd: '/tmp/plain' });
  await waitFor(() => view.querySelector('.panel-empty')?.textContent, 'Folder ini bukan repo Git.');
  expect(view.querySelectorAll('.git-graph-row')).toHaveLength(0);
}));

async function waitFor<T>(read: () => T, expected: T, tries = 50): Promise<T> {
  for (let i = 0; i < tries; i++) {
    const value = read();
    if (typeof expected === 'number' && typeof value === 'number' ? value >= expected : value === expected) return value;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  throw new Error(`Timed out waiting for ${expected}`);
}
