import { expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createChangesTab } from '../../src/ui/panel-changes.js';
import { createNodePlatform } from '../../src/platform/node.js';
import { requireAll, requireElement, requireMatch, type TestElement, withDOM } from './dom-fixture.js';
import { conversationFixture } from './partial-fixtures.js';

// Real git in a temp repo: a chat's scopes must keep files it committed, and fall back when it has no base.

const git = (cwd: string, args: string[]) => execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd, encoding: 'utf8' }).trim();
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

async function until<T>(read: () => T, expected: T): Promise<void> {
  const deadline = Date.now() + 3_000;
  while (JSON.stringify(read()) !== JSON.stringify(expected) && Date.now() < deadline) await sleep(10);
  expect(read()).toEqual(expected);
}

async function makeRepo() {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'stasiun-chat-scope-')));
  git(dir, ['init', '-q', '-b', 'main']);
  await writeFile(join(dir, 'a.txt'), 'one\n');
  git(dir, ['add', '.']);
  git(dir, ['commit', '-q', '-m', 'awal']);
  const base = git(dir, ['rev-parse', 'HEAD']);
  // The chat edits a.txt, creates b.txt and commits it; the user separately edits u.txt, which the chat never touched.
  await writeFile(join(dir, 'a.txt'), 'two\n');
  await writeFile(join(dir, 'b.txt'), 'baru\n');
  git(dir, ['add', 'b.txt']);
  git(dir, ['commit', '-q', '-m', 'chat: tambah b']);
  await writeFile(join(dir, 'u.txt'), 'milik user\n');
  await writeFile(join(dir, 'c.txt'), 'belum dilacak\n');
  return { dir, base };
}

function chatWith(dir: string, base: string) {
  return conversationFixture({
    id: 'chat-1', cwd: dir, chatBaseHead: base,
    messages: [
      { id: 'u1', role: 'user', steps: [] },
      { id: 'a1', role: 'assistant', steps: [
        { state: 'done', info: { op: 'edit', path: `${dir}/a.txt`, added: 1, removed: 1 } },
        { state: 'done', info: { op: 'create', path: `${dir}/b.txt`, added: 1, removed: 0 } },
      ] },
    ],
  });
}

const platform = createNodePlatform();

async function openScope(root: TestElement, container: HTMLElement, label: string) {
  requireElement(container, '.panel-scope-pill').dispatchEvent(new Event('click'));
  await sleep(10);
  const target = requireMatch(root, '.popover-item', item => item.textContent.includes(label));
  expect(!target.disabled).toBe(true);
  target.dispatchEvent(new Event('click'));
}

// The tab loads the selected file's diff in the background; wait for it so no load outlives the DOM fixture.
async function settle(container: HTMLElement) {
  await until(() => Boolean(container.querySelector('.panel-loading-row')), false);
}

const rowNames = (container: HTMLElement) => requireAll(container, '.change-row')
  .map(row => row.textContent.replace(/Batalkan$/, '').slice(1))
  .sort();

test('from this chat keeps files the chat committed, but not the user’s own edits', async () => {
  const { dir, base } = await makeRepo();
  try {
    await withDOM(async root => {
      const container = document.createElement('div');
      root.append(container);
      const tab = createChangesTab(container, { getPlatform: () => platform, dialogHost: root });
      tab.setCwd(dir);
      tab.setActivity(chatWith(dir, base));
      await tab.refresh();
      await openScope(root, container, 'Dari chat ini');
      await until(() => rowNames(container), ['a.txt', 'b.txt']);
      await settle(container);
      expect(requireElement(container, '.panel-scope-note').textContent).toContain('commit awalnya');
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('since initial commit lists every change since the chat started, including untracked files', async () => {
  const { dir, base } = await makeRepo();
  try {
    await withDOM(async root => {
      const container = document.createElement('div');
      root.append(container);
      const tab = createChangesTab(container, { getPlatform: () => platform, dialogHost: root });
      tab.setCwd(dir);
      tab.setActivity(chatWith(dir, base));
      await tab.refresh();
      await openScope(root, container, 'Sejak commit awal');
      await until(() => rowNames(container), ['a.txt', 'b.txt', 'c.txt', 'u.txt']);
      await settle(container);
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a chat without a starting commit lists only uncommitted files and says so', async () => {
  const { dir } = await makeRepo();
  try {
    await withDOM(async root => {
      const container = document.createElement('div');
      root.append(container);
      const tab = createChangesTab(container, { getPlatform: () => platform, dialogHost: root });
      tab.setCwd(dir);
      tab.setActivity(chatWith(dir, ''));
      await tab.refresh();
      await openScope(root, container, 'Dari chat ini');
      await until(() => rowNames(container), ['a.txt']);
      await settle(container);
      expect(requireElement(container, '.panel-scope-note').textContent).toContain('tidak punya commit awal');
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
