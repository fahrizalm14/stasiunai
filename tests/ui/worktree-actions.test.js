import { expect, test } from 'bun:test';
import { waitFor, withDOM } from './dom-fixture.js';
import { createRightPanel } from '../../src/ui/right-panel.js';
import { applyWorktree } from '../../src/ui/stored-chat.js';

const worktree = {
  path: '/Users/dev/.stasiunai/worktrees/Proyek-a1',
  base: '1234567890abcdef1234567890abcdef12345678',
  repo: '/Users/dev/project',
};

function makePlatform({ conflict = false } = {}) {
  const state = { branch: null, calls: [], ghArgs: null, pushed: false, conflict, ptyCwds: [] };
  const result = (over = {}) => ({ stdout: '', stderr: '', code: 0, signal: null, truncated: false, ...over });
  const platform = {
    kind: 'bridge',
    proc: {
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
            state.branch = args.at(-1);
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
      async mkdirp() {},
      async list() { return []; },
      async trash() {},
    },
    pty: {
      spawn({ cwd }) {
        state.ptyCwds.push(cwd);
        throw new Error('ENOSYS: node-pty tidak tersedia.');
      },
    },
    app: { async openPath() {} },
  };
  return { platform, state };
}

function setup(root, platform) {
  const shell = document.createElement('div');
  root.append(shell);
  const panel = createRightPanel({ shell, getPlatform: () => platform });
  shell.append(panel.el);
  panel.setOpen(true);
  panel.setTab('changes');
  return { shell, panel };
}

async function waitUntil(read, label = 'condition') {
  const deadline = Date.now() + 2_000;
  while (!read()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await Bun.sleep(5);
  }
}

function buttonByText(container, text) {
  return container.querySelectorAll('button').find(button => button.textContent === text);
}

test('worktree actions appear only for worktree chats and run branch, PR, and handoff flows', () => withDOM(async root => {
  const { platform, state } = makePlatform({ conflict: true });
  const { shell, panel } = setup(root, platform);
  const section = panel.el.querySelector('.panel-worktree-actions');
  expect(section.hidden).toBe(true);

  const conv = {
    id: 'wt-chat', title: 'Perbaiki Login', cwd: worktree.path, worktree,
    sessions: {}, messages: [],
  };
  panel.setConversation(conv);
  expect(section.hidden).toBe(false);
  const meta = section.querySelector('.panel-worktree-meta');
  await waitFor(() => meta.textContent, 'HEAD terlepas · 1234567');
  expect(section.textContent).toContain(worktree.path);

  // Handoff shows a conflict without closing the dialog or touching the project folder.
  buttonByText(section, 'Handoff ke folder proyek').dispatchEvent(new Event('click'));
  const dialog = shell.querySelector('.worktree-action-dialog');
  expect(dialog.open).toBe(true);
  expect(dialog.querySelector('.dialog-title').textContent).toBe('Handoff ke folder proyek?');
  dialog.querySelector('.btn-primary').dispatchEvent(new Event('click'));
  await waitUntil(() => !dialog.querySelector('.panel-status-msg').hidden, 'handoff conflict');
  expect(dialog.querySelector('.panel-status-msg').textContent).toContain('Konflik handoff');
  expect(dialog.querySelector('.panel-status-msg').textContent).toContain('note.md');
  expect(dialog.open).toBe(true);
  dialog.querySelector('.btn-secondary').dispatchEvent(new Event('click'));
  expect(dialog.open).toBe(false);

  // A successful handoff reports what was applied into the project folder.
  state.conflict = false;
  buttonByText(section, 'Handoff ke folder proyek').dispatchEvent(new Event('click'));
  dialog.querySelector('.btn-primary').dispatchEvent(new Event('click'));
  await waitUntil(() => dialog.open === false && panel.el.querySelector('.panel-changes').querySelector('.panel-status-msg').textContent.includes('Handoff selesai'), 'handoff done');
  expect(panel.el.querySelector('.panel-changes').querySelector('.panel-status-msg').textContent).toContain('folder proyek');

  // PR is refused while the worktree is still on a detached HEAD.
  buttonByText(section, 'Buat PR').dispatchEvent(new Event('click'));
  expect(dialog.open).toBe(true);
  dialog.querySelector('.btn-primary').dispatchEvent(new Event('click'));
  await waitUntil(() => !dialog.querySelector('.panel-status-msg').hidden, 'PR without branch');
  expect(dialog.querySelector('.panel-status-msg').textContent).toContain('Buat branch terlebih dahulu sebelum membuat PR.');
  expect(state.ghArgs).toBeNull();
  dialog.querySelector('.btn-secondary').dispatchEvent(new Event('click'));

  // Branch dialog proposes a slug from the chat title and updates the worktree label.
  buttonByText(section, 'Buat branch').dispatchEvent(new Event('click'));
  const branchInput = dialog.querySelector('.panel-input');
  expect(branchInput.value).toBe('worktree/perbaiki-login');
  dialog.querySelector('.btn-primary').dispatchEvent(new Event('click'));
  await waitFor(() => meta.textContent, 'Branch worktree/perbaiki-login · 1234567');
  expect(state.branch).toBe('worktree/perbaiki-login');
  expect(dialog.open).toBe(false);

  // PR dialog pushes the branch and calls gh with validated arguments.
  buttonByText(section, 'Buat PR').dispatchEvent(new Event('click'));
  expect(dialog.querySelector('.panel-input').value).toBe('Perbaiki Login');
  dialog.querySelector('.btn-primary').dispatchEvent(new Event('click'));
  await waitUntil(() => panel.el.querySelector('.panel-changes').querySelector('.panel-status-msg').textContent.includes('Pull request dibuat'), 'PR done');
  expect(state.pushed).toBe(true);
  expect(state.ghArgs).toEqual([
    'gh', 'pr', 'create', '--base=main', '--head=worktree/perbaiki-login',
    '--title=Perbaiki Login', '--body=',
  ]);
  expect(panel.el.querySelector('.panel-changes').querySelector('.panel-status-msg').textContent).toContain('https://github.com/example/repo/pull/9');

  // Switching back to a normal chat hides the worktree actions.
  panel.setConversation({ id: 'plain', title: 'Biasa', cwd: '/Users/dev/project', worktree: null, sessions: {}, messages: [] });
  expect(section.hidden).toBe(true);
}, { localStorage: { getItem: () => null, setItem() {}, removeItem() {} } }));

test('after reopening a stored chat, panels target the worktree folder and show its actions', () => withDOM(async root => {
  const { platform, state } = makePlatform();
  const { panel } = setup(root, platform);
  const restored = applyWorktree({ id: 'restored', title: 'Dipulihkan', persisted: true, sessions: {}, messages: [] }, {
    worktreePath: worktree.path, worktreeBase: worktree.base, worktreeRepo: worktree.repo,
  });
  panel.setConversation(restored);
  panel.setTab('changes');
  await waitUntil(() => state.calls.some(call =>
    call.cmd === '/usr/bin/git' && call.args.includes('status') && call.opts.cwd === worktree.path), 'status in worktree');
  expect(panel.el.querySelector('.panel-worktree-actions').hidden).toBe(false);
  await waitFor(() => panel.el.querySelector('.panel-worktree-meta').textContent, 'HEAD terlepas · 1234567');

  // Terminal spawns inside the restored worktree folder as well.
  panel.setTab('terminal');
  await waitUntil(() => state.ptyCwds.length > 0, 'terminal spawn');
  expect(state.ptyCwds[0]).toBe(worktree.path);
}, { localStorage: { getItem: () => null, setItem() {}, removeItem() {} } }));
