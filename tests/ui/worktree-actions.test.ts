import { expect, test } from 'bun:test';
import { requireAll, requireElement, requireItem, waitFor, withDOM, type TestElement } from './dom-fixture.js';
import { makePartialPlatform } from './editor-platform-fixture.js';
import { conversationFixture, partial } from './partial-fixtures.js';
import { createRightPanel } from '../../src/ui/right-panel.js';
import { applyWorktree } from '../../src/ui/stored-chat.js';
import type { ExecResult, Platform, RunOptions } from '../../src/platform/contract.js';
import type { ConversationRecord } from '../../src/core/store/records.js';

const worktree = {
  path: '/Users/dev/.stasiunai/worktrees/Proyek-a1',
  base: '1234567890abcdef1234567890abcdef12345678',
  repo: '/Users/dev/project',
};

function makePlatform({ conflict = false } = {}) {
  const state: {
    branch: string | null;
    calls: { cmd: string; args: string[]; opts: RunOptions }[];
    ghArgs: string[] | null;
    pushed: boolean;
    conflict: boolean;
    ptyCwds: (string | undefined)[];
  } = { branch: null, calls: [], ghArgs: null, pushed: false, conflict, ptyCwds: [] };
  const result = (over: Partial<ExecResult> = {}): ExecResult => ({ stdout: '', stderr: '', code: 0, signal: null, truncated: false, ...over });
  const platform = makePartialPlatform({
    kind: 'bridge',
    proc: {
      spawn: () => { throw new Error('Fake platform: proc.spawn is not implemented'); },
      async run(cmd, args, opts = {}) {
        state.calls.push({ cmd, args, opts });
        if (cmd === '/usr/bin/git') {
          if (args.includes('status')) return result({ stdout: '' });
          if (args.includes('--show-prefix')) return result();
          if (args.includes('symbolic-ref')) {
            if (args.includes('refs/remotes/origin/HEAD')) return result({ code: 1 });
            return state.branch ? result({ stdout: `${state.branch}\n` }) : result({ code: 1 });
          }
          if (args.includes('rev-parse') && args.includes('refs/remotes/origin/main')) return result();
          if (args.includes('rev-parse')) return result();
          if (args.includes('check-ref-format')) {
            const name = args.at(-1);
            return name && !name.startsWith('-') && !/\s/.test(name) ? result() : result({ code: 1 });
          }
          if (args.includes('show-ref')) return result({ code: 1 });
          if (args.includes('checkout') && args.includes('-b')) {
            state.branch = args.at(-1) ?? null;
            return result();
          }
          if (args.includes('remote') && args.includes('get-url')) return result({ stdout: 'https://example.com/repo.git' });
          if (args.includes('diff')) return result({ stdout: 'diff --git a/note.md b/note.md\n' });
          if (args.includes('ls-files')) return result();
          if (args.includes('apply')) {
            return state.conflict
              ? result({ code: 1, stderr: 'error: patch failed: note.md:1\nerror: note.md: patch does not apply' })
              : result();
          }
          if (args.includes('push')) {
            state.pushed = true;
            return result();
          }
        }
        if (cmd === '/usr/bin/env' && args[0] === 'gh') {
          // The toolbar indicator reads status with `gh pr view`; that is not a PR creation.
          if (args[2] === 'view') return result({ code: 1, stderr: 'no pull requests found for branch "x"' });
          state.ghArgs = args;
          return result({ stdout: 'https://github.com/example/repo/pull/9\n' });
        }
        return result();
      },
    },
    fs: {
      async home() { return '/Users/dev'; },
      async exists() { return true; },
      async readText() { throw new Error('ENOENT'); },
      async writeText() {},
      async appendText() {},
      async mkdirp() {},
      async list() { return []; },
      async trash() {},
      async rename() {},
    },
    pty: {
      spawn(opts) {
        state.ptyCwds.push(opts?.cwd);
        throw new Error('ENOSYS: node-pty tidak tersedia.');
      },
    },
    app: {
      async notify() {},
      async setBadge() {},
      async openPath() {},
    },
  });
  return { platform, state };
}

function setup(root: TestElement, platform: Platform) {
  const shell = document.createElement('div');
  root.append(shell);
  const panel = createRightPanel({ shell, getPlatform: () => platform });
  shell.append(panel.el);
  panel.setOpen(true);
  panel.setTab('changes');
  return { shell, panel };
}

async function waitUntil(read: () => unknown, label = 'condition') {
  const deadline = Date.now() + 2_000;
  while (!read()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await Bun.sleep(5);
  }
}

function buttonByText(container: ParentNode, text: string): TestElement {
  return requireItem(requireAll(container, 'button'), button => button.textContent === text, `button "${text}"`);
}

test('worktree actions appear only for worktree chats and run branch, PR, and handoff flows', () => withDOM(async root => {
  const { platform, state } = makePlatform({ conflict: true });
  const { shell, panel } = setup(root, platform);
  const section = requireElement(panel.el, '.panel-worktree-actions');
  expect(section.hidden).toBe(true);

  const conv = conversationFixture({
    id: 'wt-chat', title: 'Perbaiki Login', cwd: worktree.path, worktree,
    sessions: {}, messages: [],
  });
  panel.setConversation(conv);
  expect(section.hidden).toBe(false);
  const meta = requireElement(section, '.panel-worktree-meta');
  await waitFor(() => meta.textContent, 'HEAD terlepas · 1234567');
  expect(section.textContent).toContain(worktree.path);

  // Handoff shows a conflict without closing the dialog or touching the project folder.
  buttonByText(section, 'Handoff ke folder proyek').dispatchEvent(new Event('click'));
  const dialog = requireElement(shell, '.worktree-action-dialog');
  expect(dialog.open).toBe(true);
  expect(requireElement(dialog, '.dialog-title').textContent).toBe('Handoff ke folder proyek?');
  requireElement(dialog, '.btn-primary').dispatchEvent(new Event('click'));
  await waitUntil(() => !requireElement(dialog, '.panel-status-msg').hidden, 'handoff conflict');
  expect(requireElement(dialog, '.panel-status-msg').textContent).toContain('Konflik handoff');
  expect(requireElement(dialog, '.panel-status-msg').textContent).toContain('note.md');
  expect(dialog.open).toBe(true);
  requireElement(dialog, '.btn-secondary').dispatchEvent(new Event('click'));
  expect(dialog.open).toBe(false);

  // A successful handoff reports what was applied into the project folder.
  state.conflict = false;
  buttonByText(section, 'Handoff ke folder proyek').dispatchEvent(new Event('click'));
  requireElement(dialog, '.btn-primary').dispatchEvent(new Event('click'));
  const changesStatus = () => requireElement(requireElement(panel.el, '.panel-changes'), '.panel-status-msg').textContent ?? '';
  await waitUntil(() => dialog.open === false && changesStatus().includes('Handoff selesai'), 'handoff done');
  expect(changesStatus()).toContain('folder proyek');

  // PR is refused while the worktree is still on a detached HEAD.
  buttonByText(section, 'Buat PR').dispatchEvent(new Event('click'));
  expect(dialog.open).toBe(true);
  requireElement(dialog, '.btn-primary').dispatchEvent(new Event('click'));
  await waitUntil(() => !requireElement(dialog, '.panel-status-msg').hidden, 'PR without branch');
  expect(requireElement(dialog, '.panel-status-msg').textContent).toContain('Buat branch terlebih dahulu sebelum membuat PR.');
  expect(state.ghArgs).toBeNull();
  requireElement(dialog, '.btn-secondary').dispatchEvent(new Event('click'));

  // Branch dialog proposes a slug from the chat title and updates the worktree label.
  buttonByText(section, 'Buat branch').dispatchEvent(new Event('click'));
  const branchInput = requireElement(dialog, '.panel-input');
  expect(branchInput.value).toBe('worktree/perbaiki-login');
  requireElement(dialog, '.btn-primary').dispatchEvent(new Event('click'));
  await waitFor(() => meta.textContent, 'Branch worktree/perbaiki-login · 1234567');
  expect(state.branch).toBe('worktree/perbaiki-login');
  expect(dialog.open).toBe(false);

  // PR dialog pushes the branch and calls gh with validated arguments.
  buttonByText(section, 'Buat PR').dispatchEvent(new Event('click'));
  expect(requireElement(dialog, '.panel-input').value).toBe('Perbaiki Login');
  requireElement(dialog, '.btn-primary').dispatchEvent(new Event('click'));
  await waitUntil(() => changesStatus().includes('Pull request dibuat'), 'PR done');
  expect(state.pushed).toBe(true);
  expect(state.ghArgs).toEqual([
    'gh', 'pr', 'create', '--base=main', '--head=worktree/perbaiki-login',
    '--title=Perbaiki Login', '--body=',
  ]);
  expect(changesStatus()).toContain('https://github.com/example/repo/pull/9');

  // Switching back to a normal chat hides the worktree actions.
  panel.setConversation(conversationFixture({ id: 'plain', title: 'Biasa', cwd: '/Users/dev/project', worktree: null, sessions: {}, messages: [] }));
  expect(section.hidden).toBe(true);
}, { localStorage: { getItem: () => null, setItem() {}, removeItem() {} } }));

test('after reopening a stored chat, panels target the worktree folder and show its actions', () => withDOM(async root => {
  const { platform, state } = makePlatform();
  const { panel } = setup(root, platform);
  const restored = applyWorktree(conversationFixture({ id: 'restored', title: 'Dipulihkan', persisted: true, sessions: {}, messages: [] }), partial<ConversationRecord>({
    worktreePath: worktree.path, worktreeBase: worktree.base, worktreeRepo: worktree.repo,
  }));
  panel.setConversation(restored);
  panel.setTab('changes');
  await waitUntil(() => state.calls.some(call =>
    call.cmd === '/usr/bin/git' && call.args.includes('status') && call.opts.cwd === worktree.path), 'status in worktree');
  expect(requireElement(panel.el, '.panel-worktree-actions').hidden).toBe(false);
  await waitFor(() => requireElement(panel.el, '.panel-worktree-meta').textContent, 'HEAD terlepas · 1234567');

  // Terminal spawns inside the restored worktree folder as well.
  panel.setTab('terminal');
  await waitUntil(() => state.ptyCwds.length > 0, 'terminal spawn');
  expect(state.ptyCwds[0]).toBe(worktree.path);
}, { localStorage: { getItem: () => null, setItem() {}, removeItem() {} } }));
