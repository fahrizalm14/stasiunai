import { describe, expect, test } from 'bun:test';
import { requireAll, requireElement, requireMatch, waitFor, withDOM } from './dom-fixture.js';
import type { TestElement } from './dom-fixture.js';
import { makePartialPlatform } from './editor-platform-fixture.js';
import { mockExecResult, mockPlatform } from '../platform/mock.js';
import { agentStep, chatMessage, conversationFixture } from './partial-fixtures.js';
import { createMessageTimeline } from '../../src/ui/message-timeline.js';
import { createRightPanel, isInModalDialog } from '../../src/ui/right-panel.js';
import type { ChatPullRequest } from '../../src/core/pull-requests.js';
import { createChangesTab, renderDiffLines } from '../../src/ui/panel-changes.js';
import { createTerminalTab } from '../../src/ui/panel-terminal.js';
import { createBackgroundWork } from '../../src/core/background-work.js';
import type { BackgroundEvent } from '../../src/core/background-work.js';
import type { Platform, PtyHandle } from '../../src/platform/contract.js';
import type { AgentStep } from '../../src/ui/state.js';
import type { XtermModule } from '../../src/ui/terminal-assets.js';

interface PanelPlatformOptions {
  files?: Record<string, string>;
  gitStatus?: string;
  gitDiff?: string;
  hasHead?: boolean;
  gitError?: string;
}

type FakePtyHandle = PtyHandle & { onError?: (listener: (error: Error) => void) => void };

function makeFakePty(overrides: Partial<FakePtyHandle> = {}): PtyHandle {
  const handle: FakePtyHandle = {
    onData() {},
    onExit() {},
    async write() {},
    async resize() {},
    async kill() {},
    ...overrides,
  };
  return handle;
}

/** Loader stub for the xterm module. The fake classes implement only the methods these tests call. */
function fakeXtermLoader(mod: { Terminal: object; FitAddon: object }): () => Promise<XtermModule> {
  return async () => mod as XtermModule;
}

function makeLocalStorage() {
  const data = new Map<string, string>();
  return {
    getItem: (k: string): string | null => (data.has(k) ? data.get(k) ?? null : null),
    setItem: (k: string, v: unknown) => { data.set(k, String(v)); },
    removeItem: (k: string) => { data.delete(k); },
  };
}

function makeFakePanelPlatform({ files = {}, gitStatus = '', gitDiff = '', hasHead = true, gitError = '' }: PanelPlatformOptions = {}): Platform {
  const base = makePartialPlatform();
  return makePartialPlatform({
    proc: {
      spawn: base.proc.spawn,
      async run(cmd: string, args: string[]) {
        if (cmd === '/usr/bin/git' && args.includes('status')) {
          return { stdout: gitStatus, stderr: gitError, code: gitError ? 128 : 0, signal: null, truncated: false };
        }
        if (args.includes('--show-toplevel')) return { stdout: '/Users/dev/proj\n', stderr: '', code: 0, signal: null, truncated: false };
        if (args.includes('--verify') && !hasHead) return { stdout: '', stderr: '', code: 1, signal: null, truncated: false };
        if (cmd === '/usr/bin/git' && args.includes('diff')) {
          return { stdout: gitDiff, stderr: '', code: 0, signal: null, truncated: false };
        }
        return { stdout: '', stderr: '', code: 0, signal: null, truncated: false };
      },
    },
    fs: {
      ...base.fs,
      async home() { return '/Users/dev'; },
      async readText(path: string) {
        if (!(path in files)) throw new Error(`ENOENT: ${path}`);
        return files[path];
      },
      async writeText(path: string, content: string) { files[path] = content; },
      async mkdirp() {},
      async list() { return []; },
      async trash() {},
    },
    pty: {
      spawn() {
        throw Object.assign(new Error('ENOSYS: node-pty tidak tersedia.'), { code: 'ENOSYS' });
      },
    },
    app: {
      ...base.app,
      async openPath() {},
    },
  });
}

describe('ui/right-panel', () => {
  test('opens Tugas for the selected chat and keeps a subtask row as its status changes', () => withDOM(root => {
    const shell = document.createElement('div');
    root.append(shell);
    const opened: string[] = [];
    const panel = createRightPanel({
      shell,
      getPlatform: () => makeFakePanelPlatform(),
      revealTaskMessage: id => opened.push(id),
    });
    shell.append(panel.el);
    panel.setOpen(true);
    panel.setTab('');
    requireMatch(panel.el, 'button', button => button.dataset.tool === 'tasks')
      .dispatchEvent(new Event('click'));
    expect(panel.getTab()).toBe('tasks');
    const pane = requireMatch(panel.el, '.panel-tab-pane', item => item.id === 'workspace-pane-tasks');
    expect(pane.textContent).toContain('Belum ada pekerjaan latar belakang');
    const task: Partial<AgentStep> = { id: 'task', title: 'Jalankan tes', state: 'running', background: true };
    const message = { id: 'reply', steps: [task, { id: 'foreground', title: 'Langkah biasa' }] };
    const active = conversationFixture({ id: 'active', messages: [message] });
    panel.setConversation(active);
    const row = requireElement(pane, 'button');
    expect(row.textContent).toContain('Berjalan');
    task.state = 'done';
    panel.updateTurn({ conversation: active, stepsChanged: true });
    expect(pane.querySelector('button')).toBe(row);
    expect(row.textContent).toContain('Selesai');
    row.dispatchEvent(new Event('click'));
    expect(opened).toEqual([]);
    requireElement(pane, '.panel-task-open-chat').dispatchEvent(new Event('click'));
    expect(opened).toEqual(['reply']);
    panel.setConversation(conversationFixture({ id: 'other', messages: [] }));
    panel.updateTurn({ conversation: active, stepsChanged: true });
    expect(pane.querySelector('button')).toBeNull();
  }));

  test('a live plan updates a closed panel and a background turn cannot replace it', () => withDOM(async root => {
    const shell = document.createElement('div');
    root.appendChild(shell);
    const panel = createRightPanel({ shell, getPlatform: () => makeFakePanelPlatform() });
    shell.append(panel.el);
    const active = conversationFixture({ id: 'active', cwd: '/Users/dev/project', messages: [{ steps: [] }] });
    const background = conversationFixture({ id: 'background', cwd: '/Users/dev/project', messages: [{ steps: [{
      id: 'bg', kind: 'plan', state: 'done', title: 'Rencana chat lama', detail: 'Tidak ditampilkan',
    }] }] });
    panel.setOpen(false);
    panel.setConversation(active);
    active.messages[0].steps?.push(agentStep({
      id: 'a', kind: 'plan', state: 'running', title: 'Rencana chat aktif',
      info: { op: 'todo', todos: [{ text: 'Periksa file', status: 'in_progress' }] },
    }));
    panel.updateTurn({ conversation: active, planChanged: true, artifactsChanged: false });
    expect(panel.isOpen()).toBe(false);
    panel.onTurnDone(background);
    panel.setOpen(true);
    panel.setTab('plan');
    expect(requireElement(panel.el, '.plan-title').textContent).toBe('Rencana chat aktif');
    expect(requireElement(panel.el, '.plan-item').className).toContain('is-running');
  }, { localStorage: makeLocalStorage() }));

  test('plan loader stops spinning when a turn ends with error or limit', () => withDOM(async root => {
    const shell = document.createElement('div');
    root.appendChild(shell);
    const panel = createRightPanel({ shell, getPlatform: () => makeFakePanelPlatform() });
    shell.append(panel.el);
    const conv = conversationFixture({
      id: 'limit-chat',
      cwd: '/Users/dev/project',
      running: true,
      messages: [{
        id: 'ast-1',
        role: 'assistant',
        status: 'streaming',
        steps: [{
          id: 'plan-1',
          kind: 'plan',
          state: 'done',
          title: 'Rencana',
          info: { op: 'todo', todos: [{ text: 'Edit file', status: 'in_progress' }] },
        }],
      }],
    });
    panel.setOpen(true);
    panel.setTab('plan');
    panel.setConversation(conv);
    expect(requireElement(panel.el, '.plan-item').querySelector('.ui-spinner')).not.toBeNull();

    conv.running = false;
    conv.messages[0].status = 'error';
    panel.onTurnDone(conv);
    expect(requireElement(panel.el, '.plan-item').querySelector('.ui-spinner')).toBeNull();
  }, { localStorage: makeLocalStorage() }));

  test('clicking an uploaded image can open its preview in the Artifacts tab', () => withDOM(async root => {
    const shell = document.createElement('div');
    root.appendChild(shell);
    const path = '/Users/dev/.stasiunai/uploads/batch/example.gif';
    const outside = '/Users/dev/p/example.gif';
    const platform = makeFakePanelPlatform({ files: { [path]: 'GIF89a', [outside]: 'GIF89a' } });
    const panel = createRightPanel({ shell, getPlatform: () => platform });
    shell.append(panel.el);
    panel.setConversation(conversationFixture({
      id: 'chat', cwd: '/Users/dev/p', messages: [{ role: 'user', text: `Lampiran: ${path}\n\nLampiran: ${outside}` }],
    }));

    expect(await panel.openArtifact(path)).toBe(true);
    expect(panel.getTab()).toBe('artifacts');
    await waitFor(() => panel.el.querySelector<TestElement>('.artifact-image')?.src, 'data:image/gif;base64,R0lGODlh');
    expect(await panel.openArtifact(outside)).toBe(false);
  }));

  test('opens Apps from the launcher, tools menu and header without duplicating the tab', () => withDOM(async root => {
    const platform = makeFakePanelPlatform();
    const panel = createRightPanel({ shell: root, getPlatform: () => platform });
    root.appendChild(panel.el);
    panel.toggle();
    const shortcut = requireElement(panel.el, '.panel-apps-btn');
    const pane = requireMatch(panel.el, '.panel-tab-pane', item => item.id === shortcut.getAttribute('aria-controls'));
    const click = (item: TestElement) => item.dispatchEvent(new Event('click'));
    click(requireMatch(panel.el, '.panel-launch-row', item => item.dataset.tool === 'apps'));
    expect(pane.hidden).toBe(false);
    click(requireElement(panel.el, '.panel-tab-close'));
    click(requireElement(panel.el, '.panel-tools-btn'));
    click(requireMatch(root, '.popover-item', item => item.textContent === 'Aplikasi'));
    expect(panel.getTab()).toBe('apps');
    click(requireElement(panel.el, '.panel-tools-btn'));
    click(requireMatch(root, '.popover-item', item => item.textContent === 'Rencana'));
    expect(pane.hidden).toBe(true);
    click(shortcut);
    expect(pane.hidden).toBe(false);
    expect(requireAll(panel.el, '.panel-tab-btn').map(item => item.dataset.tab)).toEqual(['apps', 'plan']);
  }));

  test('opens/closes panel, toggles sidebar rail class, persists state, and switches tabs', async () => {
    const storage = makeLocalStorage();
    await withDOM(async (root) => {
      const shell = document.createElement('div');
      shell.className = 'app-shell';
      root.appendChild(shell);

      const platform = makeFakePanelPlatform();
      const panel = createRightPanel({ shell, getPlatform: () => platform });
      shell.append(panel.toggleBtn, panel.resizer, panel.el);

      expect(panel.isOpen()).toBe(false);
      expect(panel.el.hidden).toBe(true);
      expect(panel.toggleBtn.title).toContain('⌘.');
      expect(shell.className).not.toContain('is-panel-open');

      // Open via toggle button
      panel.toggleBtn.dispatchEvent(new Event('click'));
      expect(panel.isOpen()).toBe(true);
      expect(panel.el.hidden).toBe(false);
      expect(shell.className).toContain('is-panel-open');
      expect(storage.getItem('stasiunai:panel-open')).toBe('1');

      expect(requireElement(panel.el, '.panel-launcher').hidden).toBe(false);
      expect(panel.el.querySelectorAll('.panel-tab-btn')).toHaveLength(0);
      requireMatch(panel.el, '.panel-launch-row', (b) => b.dataset.tool === 'plan')
        .dispatchEvent(new Event('click'));
      expect(panel.getTab()).toBe('plan');
      expect(storage.getItem('stasiunai:panel-tab')).toBe('plan');

      const launcher = requireElement(panel.el, '.panel-launcher');
      const trigger = requireElement(panel.el, '.panel-tools-btn');
      const menu = requireElement(shell, '.popover-menu');
      const openMenu = () => trigger.dispatchEvent(new Event('click'));
      const chooseTool = (label: string) => requireMatch(menu, 'button', button => button.textContent === label)
        .dispatchEvent(new Event('click'));
      expect(trigger.title).toBe('Buka menu alat');
      expect(trigger.getAttribute('aria-label')).toBe('Buka menu alat');
      openMenu();
      expect(trigger.getAttribute('aria-expanded')).toBe('true');
      expect(launcher.hidden).toBe(true);
      expect(panel.getTab()).toBe('plan');
      expect(requireMatch(panel.el, '.panel-tab-pane', pane => pane.id === 'workspace-pane-plan').hidden).toBe(false);
      document.dispatchEvent(Object.assign(new Event('keydown', { cancelable: true }), { key: 'Escape' }));
      expect(menu.hidden).toBe(true);
      expect(document.activeElement).toBe(trigger);
      openMenu();
      openMenu();
      expect(menu.hidden).toBe(true);
      expect(document.activeElement).toBe(trigger);
      openMenu();
      chooseTool('Perubahan');
      expect(requireAll(panel.el, '.panel-tab-btn').map(btn => btn.dataset.tab)).toEqual(['plan', 'changes']);
      expect(JSON.parse(storage.getItem('stasiunai:panel-tabs') ?? 'null')).toEqual(['plan', 'changes']);
      openMenu();
      chooseTool('Rencana');
      expect(panel.getTab()).toBe('plan');
      expect(panel.el.querySelectorAll('.panel-tab-btn')).toHaveLength(2);
      openMenu();
      chooseTool('Perubahan');

      document.activeElement?.dispatchEvent(Object.assign(new Event('keydown', { cancelable: true }), { key: 'ArrowLeft' }));
      expect(panel.getTab()).toBe('plan');
      document.activeElement?.dispatchEvent(Object.assign(new Event('keydown', { cancelable: true }), { key: 'Delete' }));
      expect(panel.getTab()).toBe('changes');
      requireElement(panel.el, '.panel-tab-close').dispatchEvent(new Event('click'));
      expect(launcher.hidden).toBe(false);
      expect(JSON.parse(storage.getItem('stasiunai:panel-tabs') ?? 'null')).toEqual([]);

      // Close panel -> sidebar rail class removed
      panel.toggle();
      expect(panel.isOpen()).toBe(false);
      expect(shell.className).not.toContain('is-panel-open');
      expect(storage.getItem('stasiunai:panel-open')).toBe('0');
      await panel.refreshChanges();
    }, { localStorage: storage });
  });

  test('starts new chats with the panel closed and restores its preference on the first send', () => {
    const storage = makeLocalStorage();
    storage.setItem('stasiunai:panel-open', '1');
    return withDOM(root => {
      const shell = document.createElement('div');
      root.append(shell);
      const panel = createRightPanel({ shell, getPlatform: () => makeFakePanelPlatform() });
      shell.append(panel.toggleBtn, panel.resizer, panel.el);
      const history = conversationFixture({ id: 'history', persisted: true, messages: [] });
      const draft = conversationFixture({ id: 'draft', messages: [] });
      const projectDraft = conversationFixture({ id: 'project-draft', projectId: 'project', messages: [] });

      panel.setConversation(draft);
      expect(panel.el.hidden).toBe(true);
      expect(panel.resizer.hidden).toBe(true);
      expect(panel.toggleBtn.getAttribute('aria-expanded')).toBe('false');
      expect(shell.className).not.toContain('is-panel-open');

      panel.setConversation(history);
      expect(panel.isOpen()).toBe(true);
      panel.setConversation(projectDraft);
      expect(panel.isOpen()).toBe(false);
      panel.toggle();
      panel.setConversation(projectDraft);
      expect(panel.isOpen()).toBe(true);
      panel.toggle();
      expect(storage.getItem('stasiunai:panel-open')).toBe('1');

      panel.setConversation(history);
      expect(panel.isOpen()).toBe(true);
      panel.setConversation(draft);
      draft.messages.push(chatMessage({ role: 'user', text: 'Halo' }));
      panel.setConversation(draft);
      expect(panel.isOpen()).toBe(true);
      expect(panel.resizer.hidden).toBe(false);
      expect(panel.toggleBtn.getAttribute('aria-expanded')).toBe('true');

      panel.toggle();
      const closedDraft = conversationFixture({ id: 'closed-draft', messages: [] });
      panel.setConversation(closedDraft);
      closedDraft.messages.push(chatMessage({ role: 'user', text: 'Halo' }));
      panel.setConversation(closedDraft);
      expect(panel.isOpen()).toBe(false);
      expect(storage.getItem('stasiunai:panel-open')).toBe('0');

      const manualDraft = conversationFixture({ id: 'manual-draft', messages: [] });
      panel.setConversation(manualDraft);
      panel.toggle();
      manualDraft.messages.push(chatMessage({ role: 'user', text: 'Halo' }));
      panel.setConversation(manualDraft);
      expect(panel.isOpen()).toBe(true);
      expect(storage.getItem('stasiunai:panel-open')).toBe('0');
    }, { localStorage: storage });
  });

  test('renders diff strictly via textContent without innerHTML injection', async () => {
    await withDOM(async (root) => {
      const container = document.createElement('div');
      root.appendChild(container);

      const xssPayload = '<img src=x onerror="alert(1)">';
      renderDiffLines(container, [
        { type: 'add', oldLine: null, newLine: 1, text: xssPayload },
      ]);

      const codeEl = requireElement(container, '.diff-code');
      expect(codeEl.textContent).toBe(xssPayload);
      expect(codeEl.children.length).toBe(0);
    });
  });

  test('renders HTML and SVG artifacts in iframe with exact sandbox="allow-scripts"', async () => {
    const storage = makeLocalStorage();
    await withDOM(async (root) => {
      const shell = document.createElement('div');
      shell.className = 'app-shell';
      root.appendChild(shell);

      const platform = makeFakePanelPlatform({
        files: {
          '/Users/dev/proj/demo.html': '<h1>Halo</h1><script>console.log(1)</script>',
          '/Users/dev/proj/icon.svg': '<svg><circle r="5"/></svg>',
        },
      });
      const panel = createRightPanel({ shell, getPlatform: () => platform });
      shell.append(panel.resizer, panel.el);

      panel.setOpen(true);
      panel.setConversation(conversationFixture({
        id: 'conv-1',
        cwd: '/Users/dev/proj',
        sessions: {},
        messages: [{
          role: 'assistant',
          steps: [
            { id: 's1', kind: 'file', title: 'Write', detail: 'demo.html', state: 'done' },
            { id: 's2', kind: 'file', title: 'Write', detail: 'icon.svg', state: 'done' },
          ],
        }],
      }));

      const artifactLauncher = requireElement(panel.el, '.panel-launch-artifacts');
      await waitFor(() => artifactLauncher.querySelectorAll('.panel-launch-row').length, 2);
      const artifactBtns = panel.el.querySelectorAll('.artifact-row-btn');
      expect(artifactBtns.length).toBe(2);

      requireMatch(artifactLauncher, '.panel-launch-row', btn => btn.title.endsWith('/demo.html'))
        .dispatchEvent(new Event('click'));
      expect(panel.getTab()).toBe('artifacts');
      await waitFor(() => Boolean(panel.el.querySelector('.artifact-iframe')), true);
      const htmlIframe = requireElement(panel.el, '.artifact-iframe');
      expect(htmlIframe).not.toBeNull();
      expect(htmlIframe.getAttribute('sandbox')).toBe('allow-scripts');
      expect(htmlIframe.srcdoc).toContain('<h1>Halo</h1>');

      const viewer = requireElement(panel.el, '.artifact-preview-pane');
      const resize = requireElement(viewer, '.artifact-resize-btn');
      resize.dispatchEvent(new Event('click'));
      expect(viewer.getAttribute('role')).toBeNull();
      expect(viewer.open).toBe(true);
      expect(resize.title).toBe('Kembali ke panel');
      expect(viewer.querySelector('.artifact-iframe')).toBe(htmlIframe);

      const escape = new Event('cancel', { cancelable: true });
      viewer.dispatchEvent(escape);
      expect(escape.defaultPrevented).toBe(true);
      expect(viewer.getAttribute('role')).toBe('region');
      expect(viewer.open).toBe(true);
      expect(document.activeElement).toBe(resize);
      expect(viewer.querySelector('.artifact-iframe')).toBe(htmlIframe);

      // Click SVG artifact -> also sandboxed iframe, never injected directly into DOM
      requireMatch(panel.el, '.artifact-row-btn', btn => btn.title.endsWith('/icon.svg'))
        .dispatchEvent(new Event('click'));
      await waitFor(() => panel.el.querySelector<TestElement>('.artifact-iframe')?.srcdoc.includes('<svg>'), true);
      const svgIframe = requireElement(panel.el, '.artifact-iframe');
      expect(svgIframe).not.toBeNull();
      expect(svgIframe.getAttribute('sandbox')).toBe('allow-scripts');
      expect(svgIframe.srcdoc).toContain('<svg>');
    }, { localStorage: storage });
  });

  test('renders plan checklist items and handles ENOSYS terminal gracefully', async () => {
    const storage = makeLocalStorage();
    await withDOM(async (root) => {
      const shell = document.createElement('div');
      shell.className = 'app-shell';
      root.appendChild(shell);

      const platform = makeFakePanelPlatform();
      const fakeXterm = fakeXtermLoader({
        Terminal: class {
          loadAddon() {}
          open() {}
          write() {}
          onData() {}
        },
        FitAddon: class {
          fit() {}
        },
      });

      const panel = createRightPanel({ shell, getPlatform: () => platform, loadXtermImpl: fakeXterm });
      shell.append(panel.resizer, panel.el);
      panel.setOpen(true);
      panel.setTab('plan');

      panel.setConversation(conversationFixture({
        id: 'conv-2',
        cwd: '/Users/dev/proj',
        sessions: {},
        messages: [{
          role: 'assistant',
          steps: [
            { id: 'p1', kind: 'plan', title: 'Rencana awal', detail: 'Langkah lama', state: 'done' },
            {
              id: 'p2',
              kind: 'plan',
              title: 'Rencana aktif',
              detail: JSON.stringify([
                { text: 'Baca kode', status: 'done' },
                { text: 'Tulis tes', status: 'running' },
                { text: 'Verifikasi', status: 'pending' },
              ]),
              state: 'running',
            },
          ],
        }],
      }));

      const items = panel.el.querySelectorAll('.plan-item');
      expect(items.length).toBe(3);
      expect(items[0].className).toContain('is-done');
      expect(items[1].className).toContain('is-running');
      expect(items[2].className).toContain('is-pending');
      expect(requireElement(panel.el, '.plan-history-summary').textContent).toBe('Rencana sebelumnya (1)');

      // Terminal tab with ENOSYS PTY shows clear message instead of crashing
      panel.setTab('terminal');
      await Bun.sleep(20);
      const termStatus = requireElement(panel.el, '.term-status');
      expect(termStatus.hidden).toBe(false);
      expect(termStatus.textContent).toContain('Terminal tidak tersedia di mode ini (butuh app desktop atau node-pty).');
      expect(requireElement(termStatus, 'button').textContent).toBe('Coba lagi');
    }, { localStorage: storage });
  });
});


function setupPanel(root: HTMLElement, platform: Platform, loadXtermImpl?: () => Promise<XtermModule>) {
  const shell = document.createElement('div');
  root.appendChild(shell);
  const panel = createRightPanel({ shell, getPlatform: () => platform, loadXtermImpl });
  shell.append(panel.toggleBtn, panel.resizer, panel.el);
  panel.setConversation(conversationFixture({ id: 'test', cwd: '/Users/dev/proj', sessions: {}, messages: [] }));
  return panel;
}

const terminalUnavailable = 'Terminal tidak tersedia di mode ini (butuh app desktop atau node-pty).';

test('terminal folder menu opens the chosen folder without changing the chat worktree', () => withDOM(async root => {
  const started: (string | undefined)[] = [];
  const platform = makeFakePanelPlatform();
  platform.pty.spawn = ({ cwd } = {}) => {
    started.push(cwd);
    return makeFakePty();
  };
  const main = '/Users/dev/project folder';
  const worktree = { repo: '/Users/dev', path: '/Users/dev/worktrees/chat', base: 'abc' };
  const panel = createRightPanel({
    shell: root, getPlatform: () => platform, getOriginFolder: () => main,
    loadXtermImpl: fakeXtermLoader({ Terminal: class { open() {} onData() {} }, FitAddon: class { fit() {} } }),
  });
  root.append(panel.terminalBtn, panel.el);
  const conv = conversationFixture({ id: 'folder-menu', cwd: worktree.path, worktree, messages: [] });
  panel.setConversation(conv);
  const selected = () => requireAll(panel.el, '.term-tab-btn').find(btn => btn.getAttribute('aria-selected') === 'true')?.title;
  function openMenu() {
    panel.terminalBtn.dispatchEvent(new Event('click'));
    return requireMatch(root, '.popover-menu', menu => menu.id === panel.terminalBtn.getAttribute('aria-controls'))
      .querySelectorAll('.popover-item');
  }

  const [mainItem, worktreeItem] = openMenu();
  expect(requireElement(mainItem, '.popover-item-desc').textContent).toBe(main);
  expect(requireElement(worktreeItem, '.popover-item-desc').textContent).toBe(worktree.path);
  mainItem.dispatchEvent(new Event('click'));
  await waitFor(selected, main);
  expect(panel.isOpen()).toBe(true);
  expect(panel.getTab()).toBe('terminal');
  expect(started).toEqual([main]);

  openMenu()[1].dispatchEvent(new Event('click'));
  await waitFor(selected, worktree.path);
  openMenu()[0].dispatchEvent(new Event('click'));
  expect(selected()).toBe(main);
  expect(started).toEqual([main, worktree.path]);
  expect(conv.cwd).toBe(worktree.path);
  expect(conv.worktree).toBe(worktree);

  panel.setConversation(conversationFixture({ ...conv, worktreeMissing: true }));
  expect(openMenu()[1].disabled).toBe(true);
  panel.setConversation(conversationFixture({ id: 'ordinary', cwd: main, messages: [] }));
  const [ordinaryMain, ordinaryWorktree] = openMenu();
  expect(ordinaryWorktree.disabled).toBe(true);
  ordinaryMain.dispatchEvent(new Event('click'));
  expect(selected()).toBe(main);
}, { localStorage: makeLocalStorage() }));

test('open and active workspace tabs follow each conversation and restore after reload', () => withDOM(root => {
  const makePanel = () => createRightPanel({ shell: document.createElement('div'), getPlatform: () => null });
  const panel = makePanel();
  const first = conversationFixture({ id: 'first', persisted: true, messages: [] });
  const second = conversationFixture({ id: 'second', persisted: true, messages: [] });
  const tabs = (target: ReturnType<typeof createRightPanel>) => requireAll(target.el, '.panel-tab-btn').map(btn => btn.dataset.tab);
  panel.setConversation(first);
  panel.setTab('plan');
  panel.setTab('changes');
  panel.setConversation(second);
  expect(tabs(panel)).toEqual([]);
  panel.setTab('memory');
  panel.setConversation(first);
  expect(tabs(panel)).toEqual(['plan', 'changes']);
  expect(panel.getTab()).toBe('changes');
  panel.showSideChat();
  panel.setConversation(second);
  expect(tabs(panel)).toEqual(['memory']);
  const reloaded = makePanel();
  reloaded.setConversation(conversationFixture({ ...first }));
  expect(tabs(reloaded)).toEqual(['plan', 'changes']);
  expect(reloaded.getTab()).toBe('changes');
  reloaded.setConversation(conversationFixture({ ...second }));
  expect(reloaded.getTab()).toBe('memory');
}, { localStorage: makeLocalStorage() }));

test('a chat switching to a worktree gets its own tabs and Terminal opens in the destination folder', () => withDOM(async root => {
  const platform = makeFakePanelPlatform();
  const started: (string | undefined)[] = [];
  platform.pty.spawn = ({ cwd } = {}) => {
    started.push(cwd);
    return makeFakePty();
  };
  const createPanel = (shell: HTMLElement) => createRightPanel({
    shell, getPlatform: () => platform,
    loadXtermImpl: fakeXtermLoader({ Terminal: class { open() {} onData() {} }, FitAddon: class { fit() {} } }),
  });
  const panel = createPanel(root);
  root.append(panel.el);
  const conv = conversationFixture({ id: 'moving-chat', cwd: '/Users/dev/proj', persisted: true, messages: [] });
  const tabs = (target: ReturnType<typeof createRightPanel>) => requireAll(target.el, '.panel-tab-btn').map(btn => btn.dataset.tab);
  const selectedTerminal = () => requireAll(panel.el, '.term-tab-btn').find(btn => btn.getAttribute('aria-selected') === 'true')?.textContent;
  panel.setConversation(conv);
  panel.setOpen(true);
  panel.setTab('terminal');
  await waitFor(selectedTerminal, 'proj');
  panel.setTab('changes');
  requireElement(panel.el, '.panel-tools-btn').dispatchEvent(new Event('click'));

  conv.cwd = '/Users/dev/worktrees/chat-worktree';
  panel.setConversation(conv);
  expect(requireElement(root, '.popover-menu').hidden).toBe(true);
  expect(tabs(panel)).toEqual([]);
  panel.setTab('terminal');
  await waitFor(selectedTerminal, 'chat-worktree');
  requireElement(panel.el, '.term-add-btn').dispatchEvent(new Event('click'));
  await waitFor(selectedTerminal, 'chat-worktree (2)');
  expect(started).toEqual(['/Users/dev/proj', conv.cwd, conv.cwd]);

  conv.cwd = '/Users/dev/proj';
  panel.setConversation(conv);
  expect(tabs(panel)).toEqual(['terminal', 'changes']);
  expect(panel.getTab()).toBe('changes');

  conv.cwd = '/Users/dev/worktrees/chat-worktree';
  panel.setConversation(conv);
  expect(tabs(panel)).toEqual(['terminal']);
  expect(panel.getTab()).toBe('terminal');
  expect(selectedTerminal()).toBe('chat-worktree (2)');

  panel.setOpen(false);
  const reloaded = createPanel(document.createElement('div'));
  reloaded.setConversation(conversationFixture({ ...conv }));
  expect(tabs(reloaded)).toEqual(['terminal']);
  reloaded.setConversation(conversationFixture({ ...conv, cwd: '/Users/dev/proj' }));
  expect(reloaded.getTab()).toBe('changes');
}, { localStorage: makeLocalStorage() }));

test('opens and closes the right panel with Cmd+. and Ctrl+., and updates its tooltip', () => withDOM(async root => {
  const panel = setupPanel(root, makeFakePanelPlatform());
  for (const modifier of [{ metaKey: true }, { ctrlKey: true }]) {
    const event = Object.assign(new Event('keydown', { cancelable: true }), { key: '.' }, modifier);
    const next = !panel.isOpen();
    window.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
    expect(panel.isOpen()).toBe(next);
    expect(panel.toggleBtn.title).toBe(`${next ? 'Tutup' : 'Buka'} panel kanan (⌘.)`);
  }
  await panel.refreshChanges();
}, { localStorage: makeLocalStorage() }));

test('commit generation runs only on click for the selected agent and preserves edits and failed drafts', () => withDOM(async root => {
  const calls: string[][] = [];
  const platform = mockPlatform({ proc: { async run(_cmd, args) {
    calls.push(args);
    if (args.includes('status')) return mockExecResult({ stdout: 'M  ui.ts\0 M database.sql\0' });
    if (args.includes('--show-toplevel')) return mockExecResult({ stdout: '/project\n' });
    if (args.includes('--numstat')) return mockExecResult({ stdout: '1\t1\tui.ts\0' });
    if (args.includes('diff') && args.includes('--cached')) return mockExecResult({ stdout: '+Update button\n' });
    return mockExecResult();
  } } });
  const conv = conversationFixture({ id: 'a', activeAgent: 'agy', activeModel: 'fixture-model', activeEffort: 'low', messages: [] });
  let started = 0;
  let release: () => void = () => {};
  const pause = new Promise<void>(resolve => { release = resolve; });
  const pane = document.createElement('div');
  root.append(pane);
  const tab = createChangesTab(pane, { getPlatform: () => platform,
    startCommitMessageTask: async function* (_platform, agent, params) {
      started++;
      expect(agent).toBe('agy');
      expect(params).toMatchObject({ model: 'fixture-model', effort: 'low', cwd: '~', permission: 'read-only', minimal: true });
      expect(params.prompt).toContain('Update button');
      expect(params.prompt).not.toContain('database.sql');
      if (started === 1) await pause;
      if (started === 2) { yield { type: 'error', code: 'FIXTURE', message: 'Simulated failure' }; return; }
      yield { type: 'text', delta: 'Improve the button' };
      yield { type: 'done', status: 'success' };
    },
  });
  tab.setActivity(conv);
  tab.setCwd('/project');
  await tab.refresh({ loadSelected: false });
  const generate = requireElement(pane, '.panel-commit-generate');
  const commit = requireElement(pane, '.panel-commit-btn');
  const draft = requireElement<HTMLInputElement>(pane, '.panel-commit-input');
  expect(started).toBe(0);
  expect(commit.disabled).toBe(true);
  expect(generate.disabled).toBe(false);
  generate.dispatchEvent(new Event('click'));
  await waitFor(() => started, 1);
  draft.value = 'Draft typed during generation';
  draft.dispatchEvent(new Event('input'));
  release();
  await waitFor(() => generate.disabled, false);
  expect(draft.value).toBe('Draft typed during generation');
  generate.dispatchEvent(new Event('click'));
  await waitFor(() => started === 2 && !generate.disabled, true);
  expect(draft.value).toBe('Draft typed during generation');
  generate.dispatchEvent(new Event('click'));
  await waitFor(() => draft.value, 'Improve the button');
  expect(calls.some(args => args.includes('commit') || args.includes('push'))).toBe(false);
}));

test('Workspace shows saved PRs by chat and keeps statuses when GitHub is offline', () => withDOM(async root => {
  const items: ChatPullRequest[] = [
    { host: 'github.com', owner: 'example', repo: 'project', number: 4, title: 'Merged with branch deleted',
      state: 'merged', syncedAt: 42, url: 'https://github.com/example/project/pull/4' },
    { host: 'github.com', owner: 'example', repo: 'project', number: 5, title: 'Open pull request',
      state: 'open', syncedAt: 43, url: 'https://github.com/example/project/pull/5' },
  ];
  const source = {
    async listChatPullRequests(id: string) { return id === 'a' ? items : []; },
    async saveChatPullRequest() { throw new Error('Offline fixture should not save'); },
  };
  const platform = mockPlatform({ proc: { async run() { return mockExecResult({ code: 1, stderr: 'offline' }); } } });
  const shell = document.createElement('div');
  root.append(shell);
  const panel = createRightPanel({ shell, getPlatform: () => platform, getPullRequestStore: () => source });
  shell.append(panel.el);
  const chat = (id: string) => conversationFixture({ id, cwd: '/project', persisted: true, messages: [] });
  panel.setConversation(chat('a'));
  panel.setOpen(true, false);
  panel.setTab('');
  const section = requireElement(panel.el, '.panel-chat-pr-list');
  const refresh = requireElement(section, '.panel-icon-btn');
  await waitFor(() => !refresh.disabled && !section.hidden, true);
  expect(requireAll(section, '.panel-launch-label').map(row => row.textContent)).toEqual([
    '#4 Merged with branch deleted', '#5 Open pull request',
  ]);
  expect(requireAll(section, '.panel-chat-pr-state').map(row => row.dataset.state)).toEqual(['merged', 'open']);
  refresh.dispatchEvent(new Event('click'));
  const status = requireElement(requireElement(panel.el, '.panel-chat-pr'), '.panel-status-msg');
  await waitFor(() => !status.hidden, true);
  expect(requireAll(section, '.panel-chat-pr-row')).toHaveLength(2);
  panel.setConversation(chat('b'));
  await waitFor(() => section.hidden && !refresh.disabled, true);
  expect(section.querySelectorAll('.panel-chat-pr-row')).toHaveLength(0);
}));

test('shows additions in an unborn repo and disables both destructive staged-file controls', () => withDOM(async root => {
  const platform = makeFakePanelPlatform({
    files: { '/Users/dev/proj/notes.md': 'versi kerja\n' },
    gitStatus: 'AM notes.md\0',
    gitDiff: '@@ -0,0 +1 @@\n+versi kerja\n',
    hasHead: false,
  });
  const panel = setupPanel(root, platform);
  panel.setTab('changes');
  panel.setOpen(true);
  await waitFor(() => root.querySelector('.diff-line-add')?.querySelector('.diff-code')?.textContent, 'versi kerja');
  requireElement(root, '.change-row-btn').dispatchEvent(new Event('click'));
  await waitFor(() => root.querySelector('.diff-line-add')?.querySelector('.diff-code')?.textContent, 'versi kerja');
  expect(requireElement(requireElement(root, '.diff-line-add'), '.diff-sign').textContent).toBe('+');
  const discard = requireElement(root, '.change-discard-btn');
  expect(discard.disabled).toBe(true);
  expect(discard.title).toBe('Belum ada commit; batalkan tidak tersedia');
  expect(requireElement(root, '.panel-btn-ghost').disabled).toBe(true);
  discard.dispatchEvent(new Event('click'));
  expect(requireElement(root, '.panel-confirm-dialog').open).toBeUndefined();
}, { localStorage: makeLocalStorage() }));

test('shows Git errors as text in the panel', () => withDOM(async root => {
  const message = 'fatal: <b>dubious ownership</b>';
  const panel = setupPanel(root, makeFakePanelPlatform({ gitError: message }));
  panel.setTab('changes');
  panel.setOpen(true);
  const status = requireElement(requireElement(panel.el, '.panel-changes'), '.panel-status-msg');
  await waitFor(() => status.textContent, message);
  expect(status.children).toHaveLength(0);
}, { localStorage: makeLocalStorage() }));

test('bulk discard confirmation names the file count and the Trash count', () => withDOM(async root => {
  const panel = setupPanel(root, makeFakePanelPlatform({ gitStatus: ' M a.txt\0?? b.txt\0?? c.txt\0' }));
  panel.setTab('changes');
  panel.setOpen(true);
  await waitFor(() => requireElement(panel.el, '.panel-toolbar-title').textContent, 'Perubahan (3)');
  requireElement(panel.el, '.panel-btn-ghost').dispatchEvent(new Event('click'));
  const dialog = requireElement(root, '.panel-confirm-dialog');
  expect(dialog.open).toBe(true);
  expect(requireElement(dialog, '.dialog-body').textContent).toBe('Perubahan pada 3 file akan dibatalkan. 2 file akan dipindah ke Sampah.');
  expect(requireElement(dialog, '.ui-btn-danger').textContent).toBe('Batalkan 3 perubahan');
  expect(document.activeElement?.textContent).toBe('Batal');
}, { localStorage: makeLocalStorage() }));

test('the Browser tab is separate from Artefak and keeps its page per chat', () => withDOM(async root => {
  const panel = setupPanel(root, makeFakePanelPlatform());
  panel.setOpen(true);
  const first = conversationFixture({ id: 'one', cwd: '/Users/dev/proj', messages: [] });
  panel.setConversation(first);
  panel.setOpen(true);
  panel.setTab('browser');
  const bar = requireElement(panel.el, '.browser-bar');
  requireElement(bar, 'input').value = 'localhost:3000/demo';
  bar.dispatchEvent(new Event('submit', { cancelable: true }));
  expect(requireElement(panel.el, '.browser-frame').src).toBe('http://localhost:3000/demo');
  const artifacts = requireMatch(panel.el, '.panel-tab-pane', node => node.id === 'workspace-pane-artifacts');
  expect(artifacts.querySelector('input')).toBeNull();

  panel.setConversation(conversationFixture({ id: 'two', cwd: '/Users/dev/proj', messages: [] }));
  expect(panel.el.querySelector('.browser-frame')).toBeNull();
  panel.setConversation(first);
  panel.setOpen(true);
  panel.setTab('browser');
  expect(requireElement(panel.el, '.browser-frame').src).toBe('http://localhost:3000/demo');
  await Bun.sleep(0);
}, { localStorage: makeLocalStorage() }));

test('reports fast nonzero PTY exit and asynchronous errors, and retries without leaving finished tabs', () => withDOM(async root => {
  const platform = makeFakePanelPlatform();
  const writes: string[] = [];
  let attempts = 0;
  platform.pty.spawn = () => {
    const attempt = ++attempts;
    return makeFakePty({
      onData(listener) { if (attempt === 3) queueMicrotask(() => listener('<test>')); },
      onExit(listener) { if (attempt === 1) queueMicrotask(() => listener({ exitCode: 1 })); },
      onError(listener) { if (attempt === 2) queueMicrotask(() => listener(new Error('ENOSYS'))); },
    });
  };
  const panel = setupPanel(root, platform, fakeXtermLoader({
    Terminal: class {
      open() {}
      write(text: string) { writes.push(text); }
      onData() {}
    },
    FitAddon: class { fit() {} },
  }));
  panel.setOpen(true);
  panel.setTab('terminal');
  const status = requireElement(panel.el, '.term-status');
  for (let attempt = 1; attempt <= 2; attempt++) {
    await waitFor(() => status.querySelector('span')?.textContent, terminalUnavailable);
    expect(attempts).toBe(attempt);
    expect(panel.el.querySelector('.term-tab-btn')).toBeNull();
    requireElement(status, 'button').dispatchEvent(new Event('click'));
  }
  await waitFor(() => panel.el.querySelector('.term-tab-btn')?.textContent, 'proj');
  expect(writes).toEqual(['<test>']);
  expect(status.hidden).toBe(true);
}, { localStorage: makeLocalStorage() }));

test('opens the latest project after terminal loading and keeps the selected session when reopened', () => withDOM(async root => {
  const platform = makeFakePanelPlatform();
  const assets = Promise.withResolvers<XtermModule>();
  const started: (string | undefined)[] = [];
  const killed: (string | undefined)[] = [];
  platform.pty.spawn = ({ cwd } = {}) => {
    started.push(cwd);
    let onExit: ((exit: { exitCode: number }) => void) | undefined;
    return makeFakePty({
      onData() {},
      onExit(listener) { onExit = listener; },
      async kill() {
        killed.push(cwd);
        onExit?.({ exitCode: 1 });
      },
    });
  };

  const terminal = createTerminalTab(root, {
    getPlatform: () => platform,
    loadXtermImpl: () => assets.promise,
  });
  const selected = () => requireAll(root, '.term-tab-btn').find(btn => btn.getAttribute('aria-selected') === 'true')?.textContent;
  terminal.setCwd('/Users/dev/proj');
  terminal.onShow();
  terminal.setCwd('/Users/dev/second');
  assets.resolve({ Terminal: class { open() {} onData() {} }, FitAddon: class { fit() {} } } as unknown as XtermModule);
  await waitFor(selected, 'second');
  expect(started).toEqual(['/Users/dev/proj', '/Users/dev/second']);
  expect(killed).toEqual(['/Users/dev/proj']);

  requireElement(root, '.term-add-btn').dispatchEvent(new Event('click'));
  expect(selected()).toBe('second (2)');
  terminal.onHide();
  terminal.onShow();
  expect(selected()).toBe('second (2)');

  terminal.setCwd('/Users/dev/proj');
  expect(selected()).toBe('proj');
  expect(killed).toEqual(['/Users/dev/proj']);
}));

test('global shortcuts only stand down inside modal dialogs, not the docked artifact viewer', () => {
  const dialog = (modal: boolean) => ({
    matches: (selector: string) => selector === ':modal' && modal,
    getAttribute: () => (modal ? null : 'region'),
  });
  const inside = (found: object | null) => ({ closest: (selector: string) => (selector === 'dialog[open]' ? found : null) }) as unknown as EventTarget;
  expect(isInModalDialog(inside(dialog(false)))).toBe(false);
  expect(isInModalDialog(inside(dialog(true)))).toBe(true);
  expect(isInModalDialog(inside(null))).toBe(false);
  expect(isInModalDialog(null)).toBe(false);
  const legacy = { matches() { throw new SyntaxError(':modal'); }, getAttribute: () => null };
  expect(isInModalDialog(inside(legacy))).toBe(true);
});

test('the tasks tab only shows Berjalan while the live background owner exists', () => withDOM(root => {
  const work = createBackgroundWork();
  const shell = document.createElement('div');
  root.append(shell);
  const panel = createRightPanel({
    shell,
    getPlatform: () => makeFakePanelPlatform(),
    getBackgroundWork: () => work,
  });
  shell.append(panel.el);
  panel.setOpen(true);
  panel.setTab('tasks');
  const pane = requireMatch(panel.el, '.panel-tab-pane', item => item.id === 'workspace-pane-tasks');
  const task: Partial<AgentStep> = { id: 'task', key: 'sub-1', title: 'Subagen', state: 'running', background: true };
  const conv = conversationFixture({ id: 'chat-a', cwd: '/work/a', messages: [chatMessage({ id: 'reply', steps: [agentStep(task)] })] });
  work.start({
    owner: 'turn-1', conversationId: 'chat-a', cwd: '/work/a',
    event: { kind: 'tool', title: 'Subagen', key: 'sub-1', background: true, state: 'running' } as BackgroundEvent,
  });
  panel.setConversation(conv);
  expect(requireElement(pane, '.panel-launch-row').textContent).toContain('Berjalan');

  work.clearOwner('turn-1');
  panel.updateTurn({ conversation: conv, stepsChanged: true });
  expect(requireElement(pane, '.panel-launch-row').textContent).toContain('Status tidak tersedia');
}));

test('Background Task reveals the clicked step, explains missing stop, and stops one row only', () => withDOM(async root => {
  const shell = document.createElement('div');
  root.append(shell);
  const revealed: [string, string | undefined][] = [];
  const stopped: string[] = [];
  let release: (() => void) | undefined;
  const panel = createRightPanel({
    shell,
    getPlatform: () => makeFakePanelPlatform(),
    revealTaskMessage: (messageId, stepId) => revealed.push([messageId, stepId]),
  });
  shell.append(panel.el);
  panel.setOpen(true);
  panel.setTab('tasks');
  const pane = requireMatch(panel.el, '.panel-tab-pane', item => item.id === 'workspace-pane-tasks');
  const a = agentStep({ id: 'a', title: 'Subagen A', state: 'running', background: true });
  const b = agentStep({ id: 'b', title: 'Subagen B', state: 'running', background: true });
  const conv = conversationFixture({ id: 'chat', messages: [chatMessage({ id: 'reply', steps: [a, b, agentStep({ id: 'fg', title: 'Biasa' })] })] });
  panel.setConversation(conv);
  const rows = () => pane.querySelectorAll('.panel-launch-row');
  expect(rows().length).toBe(2);
  expect(pane.textContent).toContain('Background Task');
  expect(pane.textContent).toContain('Belum dapat dihentikan sendiri');
  // The row is an accordion: it opens the detail in the panel instead of leaving for the chat.
  rows()[1].dispatchEvent(new Event('click'));
  expect(revealed).toEqual([]);
  expect(rows()[1].getAttribute('aria-expanded')).toBe('true');
  expect(requireElement(pane, '.panel-task-detail-text').textContent).toBe('Tidak ada keluaran tersimpan untuk langkah ini.');
  requireElement(pane, '.panel-task-open-chat').dispatchEvent(new Event('click'));
  expect(revealed).toEqual([['reply', 'b']]);
  // One accordion at a time, and clicking the open row closes it.
  rows()[0].dispatchEvent(new Event('click'));
  expect(rows()[1].getAttribute('aria-expanded')).toBe('false');
  rows()[0].dispatchEvent(new Event('click'));
  expect(pane.querySelector('.panel-task-open-chat')).toBeNull();

  const panel2 = createRightPanel({
    shell,
    getPlatform: () => makeFakePanelPlatform(),
    taskControls: { stop: (_conv, task) => new Promise<void>(done => { stopped.push(task.step.id); release = done; }) },
  });
  shell.append(panel2.el);
  panel2.setOpen(true);
  panel2.setTab('tasks');
  const pane2 = requireMatch(panel2.el, '.panel-tab-pane', item => item.id === 'workspace-pane-tasks');
  panel2.setConversation(conv);
  const stops = pane2.querySelectorAll('.panel-task-stop');
  stops[0].dispatchEvent(new Event('click'));
  stops[0].dispatchEvent(new Event('click'));
  expect(stopped).toEqual(['a']);
  expect(stops[0].textContent).toBe('Menghentikan…');
  expect(stops[1].textContent).toBe('Hentikan');
  a.state = 'error';
  release?.();
  await Promise.resolve();
  panel2.updateTurn({ conversation: conv, stepsChanged: true });
  expect(pane2.querySelectorAll('.panel-launch-row')[0].textContent).toContain('Gagal');
  expect(pane2.querySelectorAll('.panel-launch-row')[1].textContent).toContain('Berjalan');
}));

test('Background Task explains the window-close limit unless the host keeps sessions', () => withDOM(root => {
  const build = (platform: Platform) => {
    const shell = document.createElement('div');
    root.append(shell);
    const panel = createRightPanel({ shell, getPlatform: () => platform });
    shell.append(panel.el);
    panel.setOpen(true);
    panel.setTab('tasks');
    panel.setConversation(conversationFixture({ id: 'c', messages: [] }));
    return requireElement(
      requireMatch(panel.el, '.panel-tab-pane', item => item.id === 'workspace-pane-tasks'),
      '.panel-task-limit',
    );
  };
  expect(build(makeFakePanelPlatform()).hidden).toBe(false);
  expect(build({ ...makeFakePanelPlatform(), sessions: {} } as Platform).hidden).toBe(true);
}));

test('a running turn shows an icon stop button until it ends', () => withDOM(root => {
  const stopped: [string, string][] = [];
  const panel = createRightPanel({
    shell: root, getPlatform: () => makeFakePanelPlatform(),
    taskControls: { stopTurn: (conv, message) => stopped.push([conv.id, message.id]) },
  });
  root.append(panel.el);
  panel.setOpen(true);
  panel.setTab('tasks');
  for (const agent of ['codex', 'claude', 'agy'] as const) {
    const message = chatMessage({ id: agent, role: 'assistant', agent, status: 'streaming', steps: [] });
    const conv = conversationFixture({ id: 'chat', messages: [message], running: true });
    panel.setConversation(conv);
    panel.updateTurn({ conversation: conv, stepsChanged: true });
    const stop = requireElement(panel.el, '.panel-task-stop');
    expect(stop).not.toBeNull();
    stop.dispatchEvent(new Event('click'));
    expect(stopped.at(-1)).toEqual(['chat', agent]);
    message.status = 'stopped';
    conv.running = false;
    panel.setConversation(conv);
    expect(panel.el.querySelector('.panel-task-stop')).toBeNull();
  }
}));

test('changing language updates the open Browser pane and preserves its address field', () => withDOM(async root => {
  const { setLocale } = await import('../../src/core/i18n/index.js');
  const shell = document.createElement('div');
  root.append(shell);
  const panel = createRightPanel({ shell, getPlatform: () => makeFakePanelPlatform() });
  panel.setOpen(true);
  panel.setTab('browser');
  const pane = requireMatch(panel.el, '.panel-tab-pane', node => node.id === 'workspace-pane-browser');
  const input = requireElement(pane, 'input');
  input.value = 'http://localhost:3000';
  try {
    setLocale('en');
    expect(panel.getTab()).toBe('browser');
    expect(panel.toggleBtn.getAttribute('aria-label')).toBe('Close right panel');
    expect(pane.textContent).toContain('Enter an address');
    expect(pane.querySelector('input')).toBe(input);
    expect(input.value).toBe('http://localhost:3000');
    expect(input.getAttribute('aria-label')).toBe('Page address');
  } finally {
    setLocale('id');
  }
}));

test('a reported file opens its own diff and a missing path never shows a different diff', () => withDOM(async root => {
  const panel = setupPanel(root, makeFakePanelPlatform({
    gitStatus: ' M other/a.js\0 M src/a.js\0',
    gitDiff: '@@ -1 +1 @@\n-before\n+after\n',
  }));
  panel.setOpen(false);
  const timeline = createMessageTimeline({
    onOpenChanges: path => panel.openChanges(path),
    displayPath: path => path.replace('/Users/dev/proj/', ''),
  });
  root.append(timeline.el);
  timeline.update('Artefak: /Users/dev/proj/src/a.js\nArtefak: /outside/a.js', []);
  const [file, missing] = timeline.el.querySelectorAll('.answer-file');
  expect(file.textContent).toBe('src/a.jsBuka');
  file.dispatchEvent(new Event('click'));
  expect(panel.isOpen()).toBe(true);
  expect(panel.getTab()).toBe('changes');
  await waitFor(() => root.querySelector('.panel-diff-title')?.textContent, 'src/a.js');
  await waitFor(() => root.querySelector('.diff-line-add')?.querySelector('.diff-code')?.textContent, 'after');
  missing.dispatchEvent(new Event('click'));
  await waitFor(() => panel.el.textContent.includes('a.js · Tidak ada perubahan'), true);
  expect(requireElement(root, '.panel-diff-wrap').hidden).toBe(true);
  expect(root.querySelector('.diff-code')).toBeNull();
}, { localStorage: makeLocalStorage() }));

test('openWorkspaceArtifact previews allowed workspace files and rejects outside or credential paths', () => withDOM(async root => {
  const panel = setupPanel(root, makeFakePanelPlatform({
    files: {
      '/Users/dev/proj/README.md': '# Workspace Doc',
      '/Users/dev/proj/.env': 'SECRET=1',
      '/outside/secret.md': '# Nope',
    },
  }));
  panel.setConversation(conversationFixture({ id: 'conv-ws', cwd: '/Users/dev/proj', messages: [] }));
  panel.setOpen(false);

  expect(await panel.openWorkspaceArtifact('/outside/secret.md')).toBe(false);
  expect(await panel.openWorkspaceArtifact('/Users/dev/proj/.env')).toBe(false);

  expect(await panel.openWorkspaceArtifact('/Users/dev/proj/README.md')).toBe(true);
  expect(panel.isOpen()).toBe(true);
  expect(panel.getTab()).toBe('artifacts');
  await waitFor(() => root.querySelector('.markdown-host')?.shadowRoot?.textContent?.includes('# Workspace Doc'), true);
  expect(panel.el.querySelector('.artifact-row-name')?.textContent).toBe('README.md');
}, { localStorage: makeLocalStorage() }));

test('terminal menu opens the chat folder in the Mac Terminal app', () => withDOM(async root => {
  const calls: [string, string[]][] = [];
  const base = makeFakePanelPlatform();
  const platform: Platform = {
    ...base,
    kind: 'desktop',
    fs: { ...base.fs, home: async () => '/Users/dev' },
    proc: {
      ...base.proc,
      async run(cmd: string, args: string[]) {
        calls.push([cmd, args]);
        return { stdout: '', stderr: '', code: 0, signal: null, truncated: false };
      },
    },
  };
  const panel = createRightPanel({ shell: root, getPlatform: () => platform });
  root.append(panel.terminalBtn, panel.el);
  panel.setConversation(conversationFixture({ id: 'mac-terminal', cwd: '~/project folder', messages: [] }));
  panel.terminalBtn.dispatchEvent(new Event('click'));
  const item = requireMatch(root, '.popover-menu', menu => menu.id === panel.terminalBtn.getAttribute('aria-controls'))
    .querySelectorAll('.popover-item')[2];
  expect(item.disabled).toBeFalsy();
  item.dispatchEvent(new Event('click'));
  const opened = () => JSON.stringify(calls.find(([cmd]) => cmd === '/usr/bin/open') ?? null);
  await waitFor(opened, JSON.stringify(['/usr/bin/open', ['-a', 'Terminal', '/Users/dev/project folder']]));
}));

test('free chat hides folder tools and restores them for projects', () => withDOM(root => {
  const panel = createRightPanel({ shell: root, getPlatform: () => makeFakePanelPlatform() });
  root.append(panel.el);
  panel.setConversation(conversationFixture({ id: 'free', freeChatId: 'free', messages: [],
    cwd: '/home/.stasiunai/artifacts/free/output' }));
  const tool = (id: string) => requireMatch(panel.el, 'button', button => button.dataset.tool === id);
  expect(panel.terminalBtn.hidden).toBe(true);
  for (const id of ['graph', 'changes', 'terminal', 'issues', 'files']) {
    expect(tool(id).hidden).toBe(true);
    panel.setTab(id);
    expect(panel.getTab()).not.toBe(id);
  }
  expect(tool('artifacts').hidden).toBe(false);
  panel.setConversation(conversationFixture({ id: 'project', projectId: 'p', cwd: '/work', messages: [] }));
  expect(panel.terminalBtn.hidden).toBe(false);
  expect(tool('changes').hidden).toBe(false);
}));
