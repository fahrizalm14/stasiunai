import { expect, test } from 'bun:test';
import { withDOM } from './dom-fixture.js';
import { makePartialPlatform } from './editor-platform-fixture.js';
import { conversationFixture, partial } from './partial-fixtures.js';
import { createWorktreeActions } from '../../src/ui/panel-worktree-actions.js';
import { createWorktreePill } from '../../src/ui/worktree-pill.js';
import { worktreeContextMembersFor } from '../../src/ui/worktree-group-helpers.js';
import { buildWorktreeContext } from '../../src/core/worktree-context.js';
import type { ExecResult } from '../../src/platform/contract.js';
import type { WorktreeGroupMember } from '../../src/core/worktree-group.js';
import type { PopoverMenuItem } from '../../src/ui/popover.js';
import type { Project } from '../../src/ui/state.js';

const groupMembers: WorktreeGroupMember[] = [
  {
    folderId: 'f1',
    name: 'Frontend',
    originPath: '/Users/dev/proj/frontend',
    repoRoot: '/Users/dev/proj/frontend',
    worktreePath: '/Users/dev/.stasiunai/worktrees/p1/c1/f1',
    baseHead: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    sourceBranch: 'main',
  },
  {
    folderId: 'f2',
    name: 'Backend',
    originPath: '/Users/dev/proj/backend',
    repoRoot: '/Users/dev/proj/backend',
    worktreePath: '/Users/dev/.stasiunai/worktrees/p1/c1/f2',
    baseHead: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
    sourceBranch: 'dev',
  },
];

test('panel-worktree-actions displays group mapping and conflict-aware multi-repo handoff switches', () => withDOM(async root => {
  const result = (over: Partial<ExecResult> = {}): ExecResult => ({
    stdout: '', stderr: '', code: 0, signal: null, truncated: false, ...over,
  });
  const platform = makePartialPlatform({
    kind: 'bridge',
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
    proc: {
      spawn: () => { throw new Error('unused'); },
      async run(cmd, args, opts = {}) {
        if (cmd === '/usr/bin/git') {
          if (args.includes('diff')) return result({ stdout: 'diff --git a/a.ts b/a.ts\n' });
          if (args.includes('ls-files')) return result();
          if (args.includes('apply')) {
            // Backend origin has a conflict; Frontend is clean
            if (opts.cwd === '/Users/dev/proj/backend') {
              return result({ code: 1, stderr: 'error: patch failed: a.ts:1' });
            }
            return result();
          }
        }
        return result();
      },
    },
  });

  const container = document.createElement('div');
  const dialogHost = document.createElement('div');
  root.append(container, dialogHost);
  let statusMessage = '';
  const actions = createWorktreeActions(container, {
    dialogHost,
    getPlatform: () => platform,
    setStatus: msg => { statusMessage = msg; },
  });

  actions.setWorktree(
    { path: groupMembers[0]!.worktreePath, base: groupMembers[0]!.baseHead, repo: groupMembers[0]!.originPath },
    'Multi-repo chat',
    groupMembers,
  );

  const listItems = container.querySelectorAll('.panel-worktree-group-item');
  expect(listItems.length).toBe(2);
  expect(listItems[0]!.textContent).toContain('Frontend');
  expect(listItems[0]!.textContent).toContain(groupMembers[0]!.worktreePath);
  expect(listItems[1]!.textContent).toContain('Backend');

  const handoffBtn = Array.from(container.querySelectorAll('button')).find(b => b.textContent === 'Handoff ke folder proyek');
  expect(handoffBtn).toBeTruthy();
  handoffBtn!.dispatchEvent(new Event('click'));

  await new Promise(resolve => setTimeout(resolve, 20));
  const switches = dialogHost.querySelectorAll<HTMLButtonElement>('.ui-switch');
  expect(switches.length).toBe(2);
  expect(switches[0]!.getAttribute('aria-checked')).toBe('true');
  expect(switches[0]!.disabled).toBe(false);
  expect(switches[1]!.getAttribute('aria-checked')).toBe('false');
  expect(switches[1]!.disabled).toBe(true);
  expect(dialogHost.textContent).toContain('Konflik:');

  const confirmBtn = Array.from(dialogHost.querySelectorAll('button')).find(b => b.textContent === 'Terapkan repo terpilih');
  confirmBtn!.dispatchEvent(new Event('click'));
  await new Promise(resolve => setTimeout(resolve, 20));
  expect(statusMessage).toContain('Handoff selesai untuk 1 repositori');
}));

test('worktree-pill shows group mapping, per-member recovery, and persisted failure recovery actions', () => withDOM(async () => {
  let openedItems: PopoverMenuItem[] = [];
  let recoveredPath = '';
  let retried = false;
  const project = partial<Project>({
    id: 'p1',
    name: 'Multi',
    path: '/Users/dev/proj/frontend',
    folders: [
      { id: 'f1', projectId: 'p1', name: 'Frontend', path: '/Users/dev/proj/frontend', canonicalPath: '/Users/dev/proj/frontend', position: 0, primary: true },
      { id: 'f2', projectId: 'p1', name: 'Backend', path: '/Users/dev/proj/backend', canonicalPath: '/Users/dev/proj/backend', position: 1, primary: false },
    ],
  });

  const pill = createWorktreePill({
    worktrees: {
      busy: () => false,
      moveToWorktree: async () => {},
      blocks: async () => [],
      remove: async () => [],
      recover: async () => {},
      recoverMember: async (_conv, path) => { recoveredPath = path; },
      retryGroupSetup: async () => { retried = true; },
      dismissGroupFailure: async () => {},
      choose: () => {},
    },
    popover: {
      openMenu: ({ items }) => { openedItems = items; },
    },
    dialog: { open: () => {} } as never,
    getProject: () => project,
  });

  // 1. Healthy group shows mapping
  const conv = conversationFixture({
    id: 'c1',
    projectId: 'p1',
    loaded: true,
    messages: [],
    worktree: { path: groupMembers[0]!.worktreePath, base: groupMembers[0]!.baseHead, repo: groupMembers[0]!.originPath },
    scopeLocations: groupMembers.map((m, idx) => ({
      folderId: m.folderId,
      originPath: m.originPath,
      workingPath: m.worktreePath,
      mode: 'worktree',
      position: idx,
      sourceBranch: m.sourceBranch,
      gitBaseHead: m.baseHead,
      worktreePath: m.worktreePath,
      snapshotRef: null,
      pullRequestUrls: [],
    })),
  });
  pill.render(conv);
  expect(pill.el.textContent).toContain('Worktree · 2 repo');
  pill.el.dispatchEvent(new Event('click'));
  expect(openedItems.some(i => i.sectionLabel === 'Pemetaan grup worktree')).toBe(true);
  expect(openedItems.some(i => i.label === 'Backend' && i.description === groupMembers[1]!.worktreePath)).toBe(true);

  // 2. Partial missing member offers per-member recovery without overwriting others
  conv.worktreeMissing = true;
  conv.worktreeMissingMembers = [{
    folderId: 'f2', name: 'Backend', originPath: groupMembers[1]!.originPath,
    worktreePath: groupMembers[1]!.worktreePath, baseHead: groupMembers[1]!.baseHead,
    exists: false, hasSnapshot: false,
  }];
  pill.render(conv);
  expect(pill.el.textContent).toContain('Worktree hilang (1/2)');
  pill.el.dispatchEvent(new Event('click'));
  const recoverBackend = openedItems.find(i => i.label === 'Pulihkan Backend');
  expect(recoverBackend).toBeTruthy();
  recoverBackend?.onSelect?.();
  await new Promise(resolve => setTimeout(resolve, 10));
  expect(recoveredPath).toBe(groupMembers[1]!.worktreePath);

  // 3. Persisted partial failure offers retry after restart
  conv.worktree = null;
  conv.worktreeMissing = false;
  conv.worktreeGroupFailure = {
    conversationId: 'c1',
    projectId: 'p1',
    failedFolderId: 'f2',
    failedFolderName: 'Backend',
    error: 'setup gagal',
    createdAt: Date.now(),
    members: [],
  };
  pill.render(conv);
  expect(pill.el.textContent).toContain('Grup worktree gagal');
  pill.el.dispatchEvent(new Event('click'));
  const retryItem = openedItems.find(i => i.label === 'Lanjutkan pembuatan grup worktree');
  expect(retryItem).toBeTruthy();
  retryItem?.onSelect?.();
  await new Promise(resolve => setTimeout(resolve, 10));
  expect(retried).toBe(true);
}));

test('group members derived from scope locations reach the model context', () => {
  const conv = conversationFixture({
    id: 'c1',
    projectId: 'p1',
    messages: [],
    scopeLocations: groupMembers.map((m, idx) => ({
      folderId: m.folderId,
      originPath: m.originPath,
      workingPath: m.worktreePath,
      mode: 'worktree',
      position: idx,
      sourceBranch: m.sourceBranch,
      gitBaseHead: m.baseHead,
      worktreePath: m.worktreePath,
      snapshotRef: null,
      pullRequestUrls: [],
    })),
  });
  const context = buildWorktreeContext({ members: worktreeContextMembersFor(conv, null) });
  expect(context).toContain('Konteks kelompok worktree:');
  for (const member of groupMembers) {
    expect(context).toContain(`${member.worktreePath} (asal ${member.originPath}`);
  }
});
