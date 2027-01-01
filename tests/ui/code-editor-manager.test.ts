import { describe, expect, test } from 'bun:test';
import { buildGitMarks } from '../../src/core/git-marks.js';
import { createCodeEditorManager, folderKey } from '../../src/ui/code-editor-manager.js';
import { makeFakeEditorPlatform, type GitAnswer } from './editor-platform-fixture.js';
import { requireAll, requireElement, requireItem, type TestElement, waitFor, withDOM } from './dom-fixture.js';

type EditorWindow = NonNullable<ReturnType<ReturnType<typeof createCodeEditorManager>['getWindow']>>;
type RepoStub = { status: string; diffs?: Record<string, string> };

function must<T>(value: T | null | undefined, label: string): T {
  if (value == null) throw new Error(`Expected ${label}`);
  return value;
}

const offline = () => Promise.reject(new Error('offline'));

/** Answers the git commands the editor sends: status per folder, one diff per path. */
function fakeGit(repos: Record<string, RepoStub>) {
  return (cwd: string | undefined, args: string[]): GitAnswer | undefined => {
    const repo = cwd ? repos[cwd] : undefined;
    if (!repo) return { code: 128, stderr: 'fatal: not a git repository' };
    if (args.includes('status')) return { stdout: repo.status };
    if (args.includes('--show-prefix')) return { stdout: '' };
    if (args.includes('--show-toplevel')) return { stdout: `${cwd}\n` };
    if (args.includes('diff')) {
      const target = args.at(-1);
      return { stdout: (target ? repo.diffs?.[target] : undefined) ?? '' };
    }
    return undefined;
  };
}

const MODIFIED_DIFF = 'diff --git a/app.js b/app.js\n--- a/app.js\n+++ b/app.js\n@@ -1 +1 @@\n-old\n+new\n';
const DELETED_DIFF = 'diff --git a/gone.js b/gone.js\ndeleted file mode 100644\n--- a/gone.js\n+++ /dev/null\n@@ -1 +0,0 @@\n-bye\n';
const STATUS_A = [' M app.js', '?? notes.txt', 'A  src/added.js', 'R  src/renamed.js\0src/before.js', ' D gone.js'].join('\0') + '\0';

function setup(root: TestElement) {
  const shell = document.createElement('div');
  root.append(shell);
  const { platform, files } = makeFakeEditorPlatform({
    '/projA/app.js': 'A app', '/projA/notes.txt': 'notes', '/projA/src/added.js': 'added', '/projA/src/renamed.js': 'renamed',
    '/projA/src/shared.js': 'shared in A',
    '/projB/app.js': 'B app', '/projB/src/shared.js': 'shared in B',
  }, ['/projA', '/projB'], {
    git: fakeGit({
      '/projA': { status: STATUS_A, diffs: { 'app.js': MODIFIED_DIFF, 'gone.js': DELETED_DIFF } },
      '/projB': { status: '' },
    }),
  });
  const manager = createCodeEditorManager({ shell, getPlatform: () => platform, loadCoreImpl: offline });
  return { shell, platform, files, manager };
}

const textareaOf = (win: EditorWindow) => requireElement<HTMLTextAreaElement>(win.el, '.code-editor-fallback');
const edit = (win: EditorWindow, value: string) => {
  const textarea = textareaOf(win);
  textarea.value = value;
  textarea.dispatchEvent(new Event('input', { bubbles: true }));
};

describe('folderKey', () => {
  test('normalizes folders without changing what they point at', () => {
    expect(folderKey('/a/b/')).toBe('/a/b');
    expect(folderKey('/')).toBe('/');
    expect(folderKey('')).toBe('~');
    expect(folderKey(undefined)).toBe('~');
  });
});

describe('ui/code-editor-manager', () => {
  test('linked roots follow the active scope without discarding open files', () => withDOM(async root => {
    const { manager } = setup(root);
    manager.setConversation({ cwd: '/projA', additionalDirs: ['/projB'] });
    manager.setOpen(true);
    const win = must(manager.getWindow('/projA'), 'workspace');
    expect(win.el.querySelector('.editor-linked-root')?.getAttribute('aria-label')).toBe('/projB');
    await manager.openFile('app.js', '/projB');
    const linked = must(manager.getWindow('/projB'), 'linked folder');
    edit(linked, 'edited');
    manager.setConversation({ cwd: '/projA', additionalDirs: [] });
    expect(win.el.querySelector('.editor-linked-root')).toBeNull();
    expect(textareaOf(linked).value).toBe('edited');
    manager.destroy();
  }));

  test('two projects open side by side and chat switches never touch their folder, tabs, or unsaved edits', () => withDOM(async root => {
    const { manager } = setup(root);
    manager.setConversation({ cwd: '/projA' });
    manager.setOpen(true);
    const winA = must(manager.getWindow('/projA'), 'window A');
    await winA.openFile('app.js');
    edit(winA, 'A edited');

    manager.setConversation({ cwd: '/projB' });
    manager.setOpen(true);
    const winB = must(manager.getWindow('/projB'), 'window B');
    await winB.openFile('app.js');
    edit(winB, 'B edited');
    expect(manager.windowCount()).toBe(2);
    expect(winA.isOpen() && winB.isOpen()).toBe(true);
    expect(winA.el).not.toBe(winB.el);

    // Move between chats, projects, and worktrees: nothing about either window changes.
    for (const cwd of ['/projA', '/projB', '/projA', '/elsewhere', '/projB']) manager.setConversation({ cwd });
    expect(winA.getCwd()).toBe('/projA');
    expect(winB.getCwd()).toBe('/projB');
    expect(winA.tabCount()).toBe(1);
    expect(winB.tabCount()).toBe(1);
    expect(textareaOf(winA).value).toBe('A edited');
    expect(textareaOf(winB).value).toBe('B edited');
    expect(winA.hasDirtyFiles() && winB.hasDirtyFiles()).toBe(true);
    expect(requireElement(winA.el, '.editor-win-title').textContent).toContain('projA');
    expect(requireElement(winB.el, '.editor-win-title').textContent).toContain('projB');
    expect(manager.hasDirtyFiles()).toBe(true);
    manager.destroy();
  }));

  test('Open in Editor from a chat finds the window of that chat folder, so equal relative paths open the right file', () => withDOM(async root => {
    const { manager } = setup(root);
    manager.setConversation({ cwd: '/projA' });
    expect(await manager.openFile('src/shared.js', '/projA')).toBe(true);
    expect(manager.windowCount()).toBe(1);
    expect(await manager.openFile('src/shared.js', '/projB')).toBe(true);
    expect(manager.windowCount()).toBe(2);
    expect(textareaOf(must(manager.getWindow('/projA'), 'window A')).value).toBe('shared in A');
    expect(textareaOf(must(manager.getWindow('/projB'), 'window B')).value).toBe('shared in B');

    // Opening again in A reuses its window and its tab.
    await manager.openFile('src/shared.js', '/projA/');
    expect(manager.windowCount()).toBe(2);
    expect(must(manager.getWindow('/projA'), 'window A').tabCount()).toBe(1);
    manager.destroy();
  }));

  test('the topbar button acts on the showing chat window only; an empty closed window is released', () => withDOM(async root => {
    const { manager } = setup(root);
    manager.setConversation({ cwd: '/projA' });
    manager.toggleBtn.dispatchEvent(new Event('click'));
    expect(manager.isOpen('/projA')).toBe(true);
    expect(manager.toggleBtn.getAttribute('aria-expanded')).toBe('true');
    manager.setConversation({ cwd: '/projB' });
    expect(manager.toggleBtn.getAttribute('aria-expanded')).toBe('false');
    manager.toggleBtn.dispatchEvent(new Event('click'));
    expect(manager.isOpen('/projA') && manager.isOpen('/projB')).toBe(true);
    manager.toggleBtn.dispatchEvent(new Event('click'));
    expect(manager.isOpen('/projB')).toBe(false);
    await waitFor(() => manager.windowCount(), 1);
    expect(manager.isOpen('/projA')).toBe(true);
    manager.destroy();
  }));

  test('closing a window with unsaved edits asks; Cancel keeps it and its text, Discard releases it', () => withDOM(async root => {
    const { manager, shell } = setup(root);
    manager.setConversation({ cwd: '/projA' });
    await manager.openFile('app.js', '/projA');
    const win = must(manager.getWindow('/projA'), 'window A');
    edit(win, 'unsaved');
    const dialog = requireItem(requireAll<HTMLDialogElement>(shell, 'dialog'), item => item.className.includes('editor-unsaved-dialog'), 'unsaved dialog');
    const choose = (label: string) => requireItem(requireAll(dialog, 'button'), button => button.textContent === label, label).dispatchEvent(new Event('click'));

    manager.toggleBtn.dispatchEvent(new Event('click'));
    await waitFor(() => dialog.open, true);
    choose('Batal');
    await waitFor(() => dialog.open, false);
    expect(manager.isOpen('/projA')).toBe(true);
    expect(textareaOf(win).value).toBe('unsaved');

    manager.toggleBtn.dispatchEvent(new Event('click'));
    await waitFor(() => dialog.open, true);
    choose('Buang perubahan');
    await waitFor(() => manager.windowCount(), 0);
    expect(manager.hasDirtyFiles()).toBe(false);
    manager.destroy();
  }));
});

describe('Git marks and diff in the editor', () => {
  test('buildGitMarks maps statuses to M, U, A, R, D and marks every parent folder', () => {
    const marks = buildGitMarks([
      { path: 'a/b/c.js', x: ' ', y: 'M', kind: 'modified' },
      { path: 'new.txt', x: '?', y: '?', kind: 'untracked' },
      { path: 'a/staged.js', x: 'A', y: ' ', kind: 'added' },
      { path: 'r.js', x: 'R', y: ' ', kind: 'renamed', origPath: 'old.js' },
      { path: 'gone.js', x: ' ', y: 'D', kind: 'deleted' },
    ]);
    expect([...marks.files].map(([path, item]) => `${path}:${item.mark}`).sort())
      .toEqual(['a/b/c.js:M', 'a/staged.js:A', 'gone.js:D', 'new.txt:U', 'r.js:R']);
    expect([...marks.folders].sort()).toEqual(['a', 'a/b']);
    expect(marks.list.map(item => item.path)).toEqual(['a/b/c.js', 'a/staged.js', 'gone.js', 'new.txt', 'r.js']);
  });

  test('each window shows the Git status of its own folder, on files and on collapsed parent folders', () => withDOM(async root => {
    const { manager } = setup(root);
    manager.setConversation({ cwd: '/projA' });
    manager.setOpen(true);
    manager.setConversation({ cwd: '/projB' });
    manager.setOpen(true);
    const winA = must(manager.getWindow('/projA'), 'window A');
    const winB = must(manager.getWindow('/projB'), 'window B');
    const markOf = (win: EditorWindow, path: string): TestElement | null => requireAll(win.el, '.editor-tree-row')
      .find(row => row.dataset.path === path)?.querySelector('.editor-git-mark') ?? null;
    await waitFor(() => markOf(winA, 'app.js')?.dataset.mark, 'M');
    expect(must(markOf(winA, 'notes.txt'), 'notes.txt mark').dataset.mark).toBe('U');
    // `src` is collapsed but still shows that it contains changes.
    expect(must(markOf(winA, 'src'), 'src mark').dataset.mark).toBe('dot');
    expect(requireElement(must(markOf(winA, 'src'), 'src mark'), '.visually-hidden').textContent).toBe('Berisi perubahan Git');
    expect(requireElement(must(markOf(winA, 'app.js'), 'app.js mark'), '.visually-hidden').textContent).toBe('Diubah');
    // B has no changes, even though A does.
    expect(markOf(winB, "app.js")).toBeNull();
    expect(requireElement(winB.el, '.editor-changes').hidden).toBe(true);

    // The changes list names every file, deleted ones included, with its letter.
    const list = requireElement(winA.el, '.editor-changes');
    expect(list.hidden).toBe(false);
    const rows = requireAll(list, '.editor-change-row');
    expect(rows.map(row => `${requireElement(row, '.editor-git-mark').dataset.mark}:${row.dataset.path}`).sort())
      .toEqual(['A:src/added.js', 'D:gone.js', 'M:app.js', 'R:src/renamed.js', 'U:notes.txt']);
    expect(requireElement(list, 'summary').textContent).toBe('Perubahan Git (5)');

    // Expanding the folder shows the marks of the files inside.
    requireItem(requireAll(winA.el, '.editor-tree-btn'), button => button.title === 'src', 'src tree button').dispatchEvent(new Event('click'));
    await waitFor(() => markOf(winA, 'src/added.js')?.dataset.mark, 'A');
    expect(must(markOf(winA, 'src/renamed.js'), 'src/renamed.js mark').dataset.mark).toBe('R');
    manager.destroy();
  }));

  test('View diff compares the file on disk with the last commit; untracked and deleted files can be reviewed', () => withDOM(async root => {
    const { manager } = setup(root);
    manager.setConversation({ cwd: '/projA' });
    await manager.openFile('app.js', '/projA');
    const win = must(manager.getWindow('/projA'), 'window A');
    const diffBtn = requireElement(win.el, '.editor-diff-btn');
    await waitFor(() => diffBtn.hidden, false);
    const pane = requireElement(win.el, '.editor-diff');
    expect(pane.hidden).toBe(true);

    edit(win, 'not saved yet');
    diffBtn.dispatchEvent(new Event('click'));
    await waitFor(() => pane.querySelector('.diff-line-add')?.querySelector('.diff-code')?.textContent, 'new');
    expect(requireElement(requireElement(pane, '.diff-line-del'), '.diff-code').textContent).toBe('old');
    expect(requireElement(pane, '.editor-diff-title').textContent).toBe('app.js');
    expect(requireElement(pane, '.editor-diff-note').textContent).toContain('belum disimpan');
    expect(requireElement(win.el, '.editor-stage').hidden).toBe(true);

    // Escape closes the pane and returns to the editor.
    const escape = Object.assign(new Event('keydown', { cancelable: true }), { key: 'Escape' });
    pane.dispatchEvent(escape);
    expect(pane.hidden).toBe(true);
    expect(requireElement(win.el, '.editor-stage').hidden).toBe(false);

    // An untracked file shows every line as an addition.
    const changeRows = requireAll(win.el, '.editor-change-row');
    requireElement(requireItem(changeRows, row => row.dataset.path === 'notes.txt', 'notes.txt row'), '.editor-change-diff').dispatchEvent(new Event('click'));
    await waitFor(() => pane.querySelector('.diff-line-add')?.querySelector('.diff-code')?.textContent, 'notes');
    expect(requireElement(pane, '.editor-diff-note').textContent).toContain('File baru');

    // A deleted file has no tab to open; the list opens its diff instead.
    requireElement(requireItem(changeRows, row => row.dataset.path === 'gone.js', 'gone.js row'), '.editor-change-open').dispatchEvent(new Event('click'));
    await waitFor(() => pane.querySelector('.diff-line-del')?.querySelector('.diff-code')?.textContent, 'bye');
    expect(requireElement(pane, '.editor-diff-title').textContent).toBe('gone.js');
    expect(win.tabCount()).toBe(1);
    manager.destroy();
  }));

  test('pruning a closed empty window removes its internal dialogs from the shell', () => withDOM(async root => {
    const { manager } = setup(root);
    manager.setConversation({ cwd: '/projA' });
    manager.setOpen(true);
    expect(root.querySelectorAll('.editor-modal-dialog').length).toBe(3);
    manager.setOpen(false);
    await waitFor(() => manager.windowCount(), 0);
    expect(root.querySelectorAll('.editor-modal-dialog').length).toBe(0);
    manager.destroy();
  }));
});
