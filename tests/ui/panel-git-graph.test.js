import { expect, test } from 'bun:test';
import { withDOM } from './dom-fixture.js';
import { createGitGraphTab } from '../../src/ui/panel-git-graph.js';

const FS = '\x1f';
const RS = '\x1e';
const HASH_A = 'aaaaaaa1111111111111111111111111111111111';
const HASH_B = 'bbbbbbb2222222222222222222222222222222222';

// Fake platform: answers only the git commands the Git Graph tab runs.
function fakePlatform() {
  const calls = [];
  return {
    calls,
    kind: 'bridge',
    fs: { home: async () => '/home/tester' },
    proc: {
      run: async (bin, args) => {
        calls.push(args);
        const cmd = args.find(arg => ['log', 'show', 'diff', 'diff-tree'].includes(arg));
        if (cmd === 'log') {
          return { code: 0, stderr: '', stdout: [
            `${HASH_A}${FS}${HASH_B}${FS}HEAD -> main${FS}Ana${FS}2026-12-18T10:00:00+07:00${FS}Ubah tampilan${RS}`,
            `\n${HASH_B}${FS}${FS}origin/main${FS}Budi${FS}2026-12-17T09:00:00+07:00${FS}Awal mula${RS}`,
          ].join('') };
        }
        if (cmd === 'show') {
          return { code: 0, stderr: '', stdout: `${HASH_A}${FS}${HASH_B}${FS}HEAD -> main${FS}Ana${FS}2026-12-18T10:00:00+07:00${FS}Ubah tampilan\n\nDetail lengkap\n` };
        }
        return { code: 0, stderr: '', stdout: 'M\0src/a.js\0A\0docs/b.md\0' };
      },
    },
  };
}

test('git graph lists commits, and clicking a row shows its message and changed files', () => withDOM(async root => {
  const view = document.createElement('div');
  root.append(view);
  const platform = fakePlatform();
  const tab = createGitGraphTab(view, { getPlatform: () => platform });
  tab.render({ id: 'chat-1', cwd: '/home/tester/proj' });

  await waitFor(() => view.querySelectorAll('.git-graph-row').length, 2);
  const rows = view.querySelectorAll('.git-graph-row');
  expect(rows[0].querySelector('.git-graph-hash').textContent).toBe('aaaaaaa');
  expect(rows[0].querySelector('.git-graph-subject').textContent).toBe('Ubah tampilan');

  rows[0].dispatchEvent(new Event('click'));
  await waitFor(() => view.querySelector('.git-graph-detail-title')?.textContent, 'Ubah tampilan');
  const detail = view.querySelector('.git-graph-detail');
  expect(detail.hidden).toBe(false);
  expect(detail.querySelector('.git-graph-message').textContent).toContain('Detail lengkap');
  expect(detail.querySelector('.git-graph-files').children).toHaveLength(2);
  expect(detail.querySelector('.git-graph-file-path').textContent).toBe('src/a.js');
  expect(platform.calls.some(args => args.includes('show'))).toBe(true);
}));

test('a folder that is not a Git repo shows a message instead of an empty list', () => withDOM(async root => {
  const view = document.createElement('div');
  root.append(view);
  const platform = fakePlatform();
  platform.proc.run = async () => ({ code: 128, stdout: '', stderr: 'fatal: not a git repository' });
  const tab = createGitGraphTab(view, { getPlatform: () => platform });
  tab.render({ id: 'chat-2', cwd: '/tmp/plain' });
  await waitFor(() => view.querySelector('.panel-empty')?.textContent, 'Folder ini bukan repo Git.');
  expect(view.querySelectorAll('.git-graph-row')).toHaveLength(0);
}));

async function waitFor(read, expected, tries = 50) {
  for (let i = 0; i < tries; i++) {
    const value = read();
    if (typeof expected === 'number' ? value >= expected : value === expected) return value;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  throw new Error(`Timed out waiting for ${expected}`);
}
