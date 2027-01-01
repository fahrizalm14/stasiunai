import { describe, expect, test } from 'bun:test';
import { createPopover } from '../../src/ui/popover.js';
import { openFolderScopeMenu } from '../../src/ui/folder-scope-menu.js';
import { createWorktreePill, type WorktreePillController } from '../../src/ui/worktree-pill.js';
import type { createWorktreeDialog } from '../../src/ui/worktree-dialog.js';
import { createConversation, type Project } from '../../src/ui/state.js';
import type { ScopeFolder } from '../../src/core/folder-scope.js';
import type { PopoverMenuItem } from '../../src/ui/popover.js';
import { withDOM } from './dom-fixture.js';
import { partial } from './partial-fixtures.js';

const folders: ScopeFolder[] = [
  { id: 'f-web', name: 'web', path: '/repo/web', primary: true, position: 0, isGit: true, branch: 'main' },
  { id: 'f-api', name: 'api', path: '/repo/api', primary: false, position: 1, isGit: true, branch: 'feat/v2' },
  { id: 'f-docs', name: 'docs', path: '/repo/docs', primary: false, position: 2, isGit: false, branch: null },
];

const folderedProject: Project = partial<Project>({
  id: 'proj-1',
  name: 'Portal',
  path: '/repo/web',
  internalPath: '/home/u/.stasiunai/projects/proj-1',
  folders: folders.map((f, i) => ({
    id: f.id,
    projectId: 'proj-1',
    path: f.path,
    canonicalPath: f.path,
    name: f.name,
    primary: Boolean(f.primary),
    position: i,
    createdAt: 1,
  })),
});

const emptyProject: Project = partial<Project>({
  id: 'proj-empty',
  name: 'Kosong',
  path: '',
  internalPath: '/home/u/.stasiunai/projects/proj-empty',
  folders: [],
});

describe('folder-scope-menu UI', () => {
  test('renders checkboxes, Git branch, Select All toggle, Manage Folders, and implicit full scope', () => withDOM((root) => {
    const popover = createPopover(root);
    const anchor = document.createElement('button');
    root.appendChild(anchor);
    const conv = createConversation({
      projectId: folderedProject.id,
      cwd: '/repo/web',
      selectedFolderIds: ['f-web'],
      activePermission: 'edit',
    });

    const selections: string[][] = [];
    let manageClicks = 0;

    openFolderScopeMenu(popover, {
      anchor,
      project: folderedProject,
      folders,
      conv,
      onChangeSelection: (ids) => { selections.push(ids); },
      onStartNewChat: () => {},
      onManageFolders: () => { manageClicks += 1; },
    });

    const menu = root.querySelector('.folder-scope-menu');
    expect(menu).not.toBeNull();
    expect(menu!.textContent).toContain('Cakupan folder proyek');
    expect(menu!.textContent).toContain('main');
    expect(menu!.textContent).toContain('feat/v2');
    expect(menu!.textContent).toContain('Tanpa pilihan');

    // Click "Pilih semua" -> selects all 3 folders
    const selectAllBtn = menu!.querySelector('.folder-scope-select-all');
    expect(selectAllBtn?.textContent).toBe('Pilih semua');
    selectAllBtn!.dispatchEvent(new Event('click', { bubbles: true }));
    expect(selections.at(-1)).toEqual(['f-web', 'f-api', 'f-docs']);
    expect(menu!.querySelector('.folder-scope-select-all')?.textContent).toBe('Hapus pilihan');

    // Click "Hapus pilihan" -> restores implicit full scope
    menu!.querySelector('.folder-scope-select-all')!.dispatchEvent(new Event('click', { bubbles: true }));
    expect(selections.at(-1)).toEqual([]);

    // A single selection narrows scope, clearing it restores the full project.
    const first = menu!.querySelectorAll('.folder-scope-checkbox')[0];
    first.checked = true;
    first.dispatchEvent(new Event('change', { bubbles: true }));
    expect(selections.at(-1)).toEqual(['f-web']);
    const checkboxes = menu!.querySelectorAll('.folder-scope-checkbox');
    checkboxes[0].checked = false;
    checkboxes[0].dispatchEvent(new Event('change', { bubbles: true }));
    expect(selections.at(-1)).toEqual([]);
    expect(menu!.querySelector('.is-error')).toBeNull();

    // Click "Kelola folder"
    const manageBtn = menu!.querySelector('.folder-scope-manage');
    expect(manageBtn?.textContent).toBe('Kelola folder');
    manageBtn!.dispatchEvent(new Event('click', { bubbles: true }));
    expect(manageClicks).toBe(1);
  }));

  test('locked conversation offers Mulai chat baru dengan cakupan ini instead of mutating live scope', () => withDOM((root) => {
    const popover = createPopover(root);
    const anchor = document.createElement('button');
    root.appendChild(anchor);
    const conv = createConversation({
      projectId: folderedProject.id,
      cwd: '/repo/web',
      selectedFolderIds: ['f-web'],
      sessions: { claude: 'sess-bound' },
      activePermission: 'read-only',
    });

    const liveChanges: string[][] = [];
    const newChatScopes: string[][] = [];

    openFolderScopeMenu(popover, {
      anchor,
      project: folderedProject,
      folders,
      conv,
      onChangeSelection: (ids) => { liveChanges.push(ids); },
      onStartNewChat: (ids) => { newChatScopes.push(ids); },
      onManageFolders: () => {},
    });

    const menu = root.querySelector('.folder-scope-menu');
    expect(menu!.querySelector('.is-locked')).not.toBeNull();

    // Toggle second folder checkbox -> does NOT call onChangeSelection; reveals "Mulai chat baru dengan cakupan ini"
    const checkboxes = menu!.querySelectorAll('.folder-scope-checkbox');
    checkboxes[1].checked = true;
    checkboxes[1].dispatchEvent(new Event('change', { bubbles: true }));
    expect(liveChanges).toEqual([]);

    // Plan mode multi-folder shows read-only isolation note
    expect(menu!.querySelector('.is-info')?.textContent).toContain('tidak menjamin isolasi baca');

    const newChatBtn = menu!.querySelector('.folder-scope-new-chat');
    expect(newChatBtn).not.toBeNull();
    expect(newChatBtn!.textContent).toBe('Mulai chat baru dengan cakupan ini');
    newChatBtn!.dispatchEvent(new Event('click', { bubbles: true }));
    expect(newChatScopes).toEqual([['f-web', 'f-api']]);
  }));
});

describe('worktree-pill empty project & non-Git exclusion handling', () => {
  test('hides worktree pill for empty project (0 registered folders)', () => withDOM(() => {
    const pill = createWorktreePill({
      worktrees: partial<WorktreePillController>({ busy: () => false }),
      popover: { openMenu: () => {} },
      dialog: partial<ReturnType<typeof createWorktreeDialog>>({}),
      getProject: () => emptyProject,
    });
    const conv = createConversation({
      projectId: emptyProject.id,
      cwd: '/home/u/.stasiunai/projects/proj-empty/workspace',
      gitBase: { root: '/repo/web', head: 'abc1234', label: 'abc1234' },
    });
    pill.render(conv);
    expect(pill.el.hidden).toBe(true);
  }));

  test('opens worktree menu for foldered project with gitBase', () => withDOM(() => {
    let openedItems: PopoverMenuItem[] = [];
    let mode = 'project';
    const pill = createWorktreePill({
      worktrees: partial<WorktreePillController>({ busy: () => false, choose: (_, next) => { mode = next; } }),
      popover: {
        openMenu: ({ items }) => { openedItems = items; },
      },
      dialog: partial<ReturnType<typeof createWorktreeDialog>>({}),
      getProject: () => folderedProject,
    });
    const conv = createConversation({
      projectId: folderedProject.id,
      cwd: '/repo/web',
      additionalDirs: ['/repo/docs'],
      selectedFolderIds: ['f-web', 'f-docs'],
      gitBase: { root: '/repo/web', head: 'abc1234', label: 'abc1234' },
    });
    pill.render(conv);
    expect(pill.el.hidden).toBe(false);
    pill.el.dispatchEvent(new Event('click', { bubbles: true }));
    const worktree = openedItems.find(item => item.label === 'Worktree terpisah');
    expect(worktree?.disabled).toBe(false);
    worktree?.onSelect?.();
    expect(mode).toBe('worktree');
  }));
});
