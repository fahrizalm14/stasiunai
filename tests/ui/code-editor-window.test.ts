import { describe, expect, test } from 'bun:test';
import { createCodeEditorWindow } from '../../src/ui/code-editor-window.js';
import { clampBounds } from '../../src/ui/floating-window.js';
import { makeFakeEditorPlatform } from './editor-platform-fixture.js';
import { waitFor, withDOM } from './dom-fixture.js';

function makeKeyEvent(key, extra = {}) {
  const event = new Event('keydown', { bubbles: true, cancelable: true });
  Object.assign(event, { key, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, isComposing: false }, extra);
  return event;
}

function makePointerEvent(type, extra = {}) {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.assign(event, { button: 0, buttons: 1, clientX: 0, clientY: 0, pointerId: 1 }, extra);
  return event;
}

describe('ui/code-editor-window', () => {
  test('opens non-modally via show() so sibling composer stays interactive', () => withDOM(async root => {
    const shell = document.createElement('div');
    const composerInput = document.createElement('textarea');
    shell.append(composerInput);
    root.append(shell);

    let showCalls = 0;
    let showModalCalls = 0;
    const { platform } = makeFakeEditorPlatform({ '/proj/index.js': 'console.log(1);\n' });
    const editor = createCodeEditorWindow({
      shell,
      getPlatform: () => platform,
      loadCoreImpl: () => Promise.reject(new Error('offline')),
    });
    const origShowModal = editor.el.showModal.bind(editor.el);
    editor.el.show = () => { showCalls += 1; editor.el.open = true; };
    editor.el.showModal = () => { showModalCalls += 1; origShowModal(); };

    editor.setConversation({ cwd: '/proj' });
    editor.toggleBtn.dispatchEvent(new Event('click'));

    expect(editor.isOpen()).toBe(true);
    expect(showCalls).toBe(1);
    expect(showModalCalls).toBe(0);
    expect(editor.el.hidden).toBe(false);
    // The Claude host must not offer its comment composer on text selected in the editor.
    expect(editor.el.getAttribute('data-uncommentable')).toBe('');

    composerInput.focus();
    expect(document.activeElement).toBe(composerInput);
    editor.destroy();
  }));

  test('supports dragging header and keyboard arrow movement with viewport clamping', () => withDOM(async root => {
    const shell = document.createElement('div');
    root.append(shell);
    const { platform } = makeFakeEditorPlatform({ '/proj/a.js': 'a' });
    const editor = createCodeEditorWindow({
      shell,
      getPlatform: () => platform,
      loadCoreImpl: () => Promise.reject(new Error('offline')),
    });
    editor.setConversation({ cwd: '/proj' });
    editor.setOpen(true);

    const header = editor.el.querySelector('.editor-win-header');
    const handle = editor.el.querySelector('.editor-drag-handle');
    const beforeLeft = parseInt(editor.el.style.left, 10);
    const beforeTop = parseInt(editor.el.style.top, 10);

    header.dispatchEvent(makePointerEvent('pointerdown', { clientX: 100, clientY: 50 }));
    header.dispatchEvent(makePointerEvent('pointermove', { clientX: 60, clientY: 90 }));
    header.dispatchEvent(makePointerEvent('pointerup', { clientX: 60, clientY: 90, buttons: 0 }));

    expect(parseInt(editor.el.style.left, 10)).toBe(beforeLeft - 40);
    expect(parseInt(editor.el.style.top, 10)).toBe(beforeTop + 40);

    const movedLeft = parseInt(editor.el.style.left, 10);
    handle.dispatchEvent(makeKeyEvent('ArrowLeft'));
    expect(parseInt(editor.el.style.left, 10)).toBe(movedLeft - 24);

    const clamped = clampBounds({ left: -9999, top: 9999, width: 600, height: 400 }, 1000, 700);
    expect(clamped.left).toBeGreaterThan(-600);
    expect(clamped.top).toBeLessThanOrEqual(700 - 48);
    editor.destroy();
  }));

  test('expands nested accordion tree lazily and toggles hidden files', () => withDOM(async root => {
    const shell = document.createElement('div');
    root.append(shell);
    const { platform } = makeFakeEditorPlatform({
      '/proj/src/ui/app.js': 'export const ok = true;\n',
      '/proj/.hidden': 'secret-dot',
      '/proj/README.md': '# Hi\n',
    });
    const editor = createCodeEditorWindow({
      shell,
      getPlatform: () => platform,
      loadCoreImpl: () => Promise.reject(new Error('offline')),
    });
    editor.setConversation({ cwd: '/proj' });
    editor.setOpen(true);

    await waitFor(() => editor.el.querySelectorAll('.editor-tree-btn').length === 2, true);
    expect(editor.el.querySelectorAll('.editor-tree-btn').map(el => el.title))
      .toEqual(['src', 'README.md']);

    // Expand src -> ui -> app.js
    const srcBtn = editor.el.querySelectorAll('.editor-tree-btn').find(b => b.title === 'src');
    srcBtn.dispatchEvent(new Event('click'));
    await waitFor(() => editor.el.querySelectorAll('.editor-tree-btn').some(b => b.title === 'src/ui'), true);

    const uiBtn = editor.el.querySelectorAll('.editor-tree-btn').find(b => b.title === 'src/ui');
    uiBtn.dispatchEvent(new Event('click'));
    await waitFor(() => editor.el.querySelectorAll('.editor-tree-btn').some(b => b.title === 'src/ui/app.js'), true);

    // Toggle hidden files
    editor.el.querySelector('.editor-tool-hidden').dispatchEvent(new Event('click'));
    await waitFor(() => editor.el.querySelectorAll('.editor-tree-btn').some(b => b.title === '.hidden'), true);

    // Collapse all
    editor.el.querySelector('.editor-tool-collapse').dispatchEvent(new Event('click'));
    expect(editor.el.querySelectorAll('.editor-tree-btn').some(b => b.title === 'src/ui')).toBe(false);
    editor.destroy();
  }));

  test('edits, marks dirty, saves with Cmd+S in offline fallback, and triggers onFilesChanged', () => withDOM(async root => {
    const shell = document.createElement('div');
    root.append(shell);
    let changedCalls = 0;
    const { platform, files } = makeFakeEditorPlatform({ '/proj/main.js': 'const a = 1;\n' });
    const editor = createCodeEditorWindow({
      shell,
      getPlatform: () => platform,
      onFilesChanged: () => { changedCalls += 1; },
      loadCoreImpl: () => Promise.reject(new Error('offline')),
    });
    editor.setConversation({ cwd: '/proj' });
    editor.setOpen(true);

    await waitFor(() => editor.el.querySelectorAll('.editor-tree-btn').length === 1, true);
    editor.el.querySelector('.editor-tree-btn').dispatchEvent(new Event('click'));
    await waitFor(() => editor.el.querySelector('.editor-tab-btn') !== null, true);

    const textarea = editor.el.querySelector('.code-editor-fallback');
    expect(textarea.hidden).toBe(false);
    expect(textarea.value).toBe('const a = 1;\n');
    await waitFor(() => editor.el.querySelector('.editor-fallback-badge').hidden === false, true);

    textarea.value = 'const a = 2;\n';
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
    expect(editor.hasDirtyFiles()).toBe(true);
    expect(editor.el.querySelector('.editor-tab-dirty')).not.toBeNull();

    textarea.dispatchEvent(makeKeyEvent('s', { metaKey: true }));
    await waitFor(() => !editor.hasDirtyFiles(), true);
    expect(files.get('/proj/main.js')).toBe('const a = 2;\n');
    expect(changedCalls).toBe(1);
    expect(editor.el.querySelector('.editor-tab-dirty')).toBeNull();
    editor.destroy();
  }));

  test('mounts mock CodeMirror and loads language mode on demand', () => withDOM(async root => {
    const shell = document.createElement('div');
    root.append(shell);
    const loadedModes = [];
    const options = {};
    let value = '';
    const listeners = new Map();
    const mockCM = (_host, cfg) => {
      Object.assign(options, cfg);
      value = cfg.value || '';
      return {
        on: (event, fn) => listeners.set(event, fn),
        getValue: () => value,
        setValue: next => { value = next; listeners.get('change')?.(); },
        setOption: (k, v) => { options[k] = v; },
        clearHistory() {},
        setCursor() {},
        getCursor: () => ({ line: 0, ch: 0 }),
        focus() {},
        refresh() {},
      };
    };

    const { platform } = makeFakeEditorPlatform({ '/proj/index.ts': 'const n: number = 42;\n' });
    const editor = createCodeEditorWindow({
      shell,
      getPlatform: () => platform,
      loadCoreImpl: async () => mockCM,
      loadModeImpl: async modeKey => { loadedModes.push(modeKey); },
    });
    editor.setConversation({ cwd: '/proj' });
    editor.setOpen(true);

    await editor.openFile('index.ts');
    await waitFor(() => loadedModes.includes('javascript'), true);
    expect(value).toBe('const n: number = 42;\n');
    expect(options.mode).toEqual({ name: 'javascript', typescript: true });
    expect(editor.el.querySelector('.editor-cm-host').hidden).toBe(false);
    expect(editor.el.querySelector('.code-editor-fallback').hidden).toBe(true);
    editor.destroy();
  }));

  test('shows conflict banner when disk changes before save and allows reload or overwrite', () => withDOM(async root => {
    const shell = document.createElement('div');
    root.append(shell);
    const { platform, files } = makeFakeEditorPlatform({ '/proj/note.md': 'v1' });
    const editor = createCodeEditorWindow({
      shell,
      getPlatform: () => platform,
      loadCoreImpl: () => Promise.reject(new Error('offline')),
    });
    editor.setConversation({ cwd: '/proj' });
    editor.setOpen(true);
    await editor.openFile('note.md');

    const textarea = editor.el.querySelector('.code-editor-fallback');
    textarea.value = 'local edit';
    textarea.dispatchEvent(new Event('input', { bubbles: true }));

    // External modification on disk
    files.set('/proj/note.md', 'agent edit');
    editor.el.querySelector('.editor-save-btn').dispatchEvent(new Event('click'));

    const banner = editor.el.querySelectorAll('.editor-banner')[0];
    await waitFor(() => banner.hidden === false, true);
    expect(files.get('/proj/note.md')).toBe('agent edit');

    // Overwrite forces save
    banner.querySelector('.panel-btn-primary').dispatchEvent(new Event('click'));
    await waitFor(() => !editor.hasDirtyFiles(), true);
    expect(files.get('/proj/note.md')).toBe('local edit');
    expect(banner.hidden).toBe(true);
    editor.destroy();
  }));

  test('creates new file via prompt dialog, renames open tab, and trashes via confirm dialog', () => withDOM(async root => {
    const shell = document.createElement('div');
    root.append(shell);
    let menuOpts = null;
    const { platform, files, trashed } = makeFakeEditorPlatform({ '/proj/old.js': 'old' });
    const editor = createCodeEditorWindow({
      shell,
      getPlatform: () => platform,
      openMenu: opts => { menuOpts = opts; return true; },
      loadCoreImpl: () => Promise.reject(new Error('offline')),
    });
    editor.setConversation({ cwd: '/proj' });
    editor.setOpen(true);
    await waitFor(() => editor.el.querySelectorAll('.editor-tree-btn').length === 1, true);

    // Create new file
    editor.el.querySelector('.editor-tool-new-file').dispatchEvent(new Event('click'));
    const dialogs = shell.querySelectorAll('dialog');
    const promptDlg = dialogs.find(d => d.querySelector('.editor-modal-input'));
    const confirmDlg = dialogs.find(d => !d.querySelector('.editor-modal-input') && d !== editor.el);
    expect(promptDlg.open).toBe(true);
    const input = promptDlg.querySelector('.editor-modal-input');
    input.value = 'created.js';
    promptDlg.querySelector('form').dispatchEvent(new Event('submit', { cancelable: true }));
    await waitFor(() => files.has('/proj/created.js') && editor.el.querySelectorAll('.editor-tab-btn').some(b => b.dataset.path === 'created.js'), true);

    // Rename via row menu
    const createdRow = editor.el.querySelectorAll('.editor-tree-row').find(r => r.dataset.path === 'created.js');
    createdRow.querySelector('.editor-tree-more').dispatchEvent(new Event('click'));
    menuOpts.items.find(item => item.icon === 'pencil').onSelect();
    input.value = 'renamed.js';
    promptDlg.querySelector('form').dispatchEvent(new Event('submit', { cancelable: true }));
    await waitFor(() => files.has('/proj/renamed.js') && editor.el.querySelectorAll('.editor-tab-btn').some(b => b.dataset.path === 'renamed.js'), true);

    // Trash via row menu + confirm modal
    const renamedRow = editor.el.querySelectorAll('.editor-tree-row').find(r => r.dataset.path === 'renamed.js');
    renamedRow.querySelector('.editor-tree-more').dispatchEvent(new Event('click'));
    menuOpts.items.find(item => item.icon === 'trash').onSelect();
    expect(confirmDlg.open).toBe(true);
    confirmDlg.querySelector('.btn-primary').dispatchEvent(new Event('click'));
    await waitFor(() => trashed.includes('/proj/renamed.js'), true);
    expect(editor.el.querySelectorAll('.editor-tab-btn').some(b => b.dataset.path === 'renamed.js')).toBe(false);
    editor.destroy();
  }));

  test('a bound window keeps its folder, tabs, and unsaved edit when the chat moves to another folder', () => withDOM(async root => {
    const shell = document.createElement('div');
    root.append(shell);
    const { platform } = makeFakeEditorPlatform({ '/projA/app.js': 'a', '/projB/other.js': 'b' });
    const editor = createCodeEditorWindow({ shell, getPlatform: () => platform, loadCoreImpl: () => Promise.reject(new Error('offline')) });
    editor.setConversation({ cwd: '/projA' });
    editor.setOpen(true);
    await editor.openFile('app.js');
    const textarea = editor.el.querySelector('.code-editor-fallback');
    textarea.value = 'dirty change';
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
    expect(editor.hasDirtyFiles()).toBe(true);

    editor.setConversation({ cwd: '/projB' });
    expect(editor.getCwd()).toBe('/projA');
    expect(editor.tabCount()).toBe(1);
    expect(editor.hasDirtyFiles()).toBe(true);
    expect(editor.el.querySelector('.editor-win-title').textContent).toContain('projA');
    expect(shell.querySelectorAll('dialog').some(dialog => dialog !== editor.el && dialog.open)).toBe(false);
    editor.destroy();
  }));

  test('closing a dirty tab offers Save, Discard changes, and Cancel; Cancel keeps the tab and its edit', () => withDOM(async root => {
    const shell = document.createElement('div');
    root.append(shell);
    const { platform, files } = makeFakeEditorPlatform({ '/proj/app.js': 'a' });
    const editor = createCodeEditorWindow({ shell, cwd: '/proj', getPlatform: () => platform, loadCoreImpl: () => Promise.reject(new Error('offline')) });
    editor.setOpen(true);
    await editor.openFile('app.js');
    const edit = value => {
      const textarea = editor.el.querySelector('.code-editor-fallback');
      textarea.value = value;
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    };
    const dialog = () => shell.querySelectorAll('dialog').find(item => item.className.includes('editor-unsaved-dialog'));
    const choose = label => dialog().querySelectorAll('button').find(button => button.textContent === label).dispatchEvent(new Event('click'));
    const closeTab = () => editor.el.querySelector('.editor-tab-close').dispatchEvent(new Event('click'));

    edit('one');
    closeTab();
    await waitFor(() => dialog().open, true);
    expect(dialog().querySelectorAll('button').map(button => button.textContent)).toEqual(['Batal', 'Buang perubahan', 'Simpan']);
    choose('Batal');
    await waitFor(() => dialog().open, false);
    expect(editor.tabCount()).toBe(1);
    expect(editor.hasDirtyFiles()).toBe(true);
    expect(files.get('/proj/app.js')).toBe('a');

    closeTab();
    await waitFor(() => dialog().open, true);
    choose('Simpan');
    await waitFor(() => editor.tabCount(), 0);
    expect(files.get('/proj/app.js')).toBe('one');

    await editor.openFile('app.js');
    edit('two');
    closeTab();
    await waitFor(() => dialog().open, true);
    choose('Buang perubahan');
    await waitFor(() => editor.tabCount(), 0);
    expect(files.get('/proj/app.js')).toBe('one');
    editor.destroy();
  }));

  test('closing a window with unsaved edits asks first; Cancel keeps the window open with its tabs', () => withDOM(async root => {
    const shell = document.createElement('div');
    root.append(shell);
    const { platform, files } = makeFakeEditorPlatform({ '/proj/app.js': 'a' });
    const editor = createCodeEditorWindow({ shell, cwd: '/proj', getPlatform: () => platform, loadCoreImpl: () => Promise.reject(new Error('offline')) });
    editor.setOpen(true);
    await editor.openFile('app.js');
    const textarea = editor.el.querySelector('.code-editor-fallback');
    textarea.value = 'changed';
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
    const dialog = shell.querySelectorAll('dialog').find(item => item.className.includes('editor-unsaved-dialog'));
    const choose = label => dialog.querySelectorAll('button').find(button => button.textContent === label).dispatchEvent(new Event('click'));

    editor.el.querySelector('.editor-close-btn').dispatchEvent(new Event('click'));
    await waitFor(() => dialog.open, true);
    choose('Batal');
    await waitFor(() => dialog.open, false);
    expect(editor.isOpen()).toBe(true);
    expect(editor.hasDirtyFiles()).toBe(true);

    editor.setOpen(false);
    await waitFor(() => dialog.open, true);
    choose('Simpan semua');
    await waitFor(() => editor.isOpen(), false);
    expect(files.get('/proj/app.js')).toBe('changed');
    expect(editor.hasDirtyFiles()).toBe(false);
    editor.destroy();
  }));

  test('supports live Markdown split/preview and sandboxed HTML/SVG preview while hiding switch for JS', () => withDOM(async root => {
    const shell = document.createElement('div');
    root.append(shell);
    const { platform } = makeFakeEditorPlatform({
      '/proj/README.md': '# Hello Preview',
      '/proj/index.html': '<h1>Hi HTML</h1>',
      '/proj/icon.svg': '<svg viewBox="0 0 10 10"></svg>',
      '/proj/app.js': 'export const a = 1;',
    });
    const editor = createCodeEditorWindow({
      shell,
      getPlatform: () => platform,
      loadCoreImpl: () => Promise.reject(new Error('offline')),
    });
    try {
      editor.setConversation({ cwd: '/proj' });
      editor.setOpen(true);

      // .js hides view switcher
      await editor.openFile('app.js');
      expect(editor.el.querySelector('.editor-view-switch').hidden).toBe(true);

      // .md shows view switcher, split updates live on input
      await editor.openFile('README.md');
      const viewSwitch = editor.el.querySelector('.editor-view-switch');
      expect(viewSwitch.hidden).toBe(false);
      const [codeBtn, splitBtn, previewBtn] = viewSwitch.querySelectorAll('.editor-view-btn');
      splitBtn.dispatchEvent(new Event('click'));
      const workspace = editor.el.querySelector('.editor-workspace');
      expect(workspace.className).toContain('is-mode-split');
      expect(editor.el.querySelector('.editor-surface-host').hidden).toBe(false);
      expect(editor.el.querySelector('.editor-preview-host').hidden).toBe(false);
      expect(editor.el.querySelector('.markdown-host').shadowRoot.textContent).toContain('# Hello Preview');

      const textarea = editor.el.querySelector('.code-editor-fallback');
      textarea.value = '# Live Updated';
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
      await waitFor(() => editor.el.querySelector('.markdown-host').shadowRoot.textContent.includes('# Live Updated'), true);

      previewBtn.dispatchEvent(new Event('click'));
      expect(workspace.className).toContain('is-mode-preview');
      expect(editor.el.querySelector('.editor-surface-host').hidden).toBe(true);
      expect(editor.el.querySelector('.editor-preview-host').hidden).toBe(false);
      codeBtn.dispatchEvent(new Event('click'));
      expect(editor.el.querySelector('.editor-preview-host').hidden).toBe(true);

      // .html and .svg render sandboxed iframe without allow-same-origin
      await editor.openFile('index.html');
      editor.el.querySelectorAll('.editor-view-btn')[2].dispatchEvent(new Event('click'));
      const htmlFrame = editor.el.querySelector('.editor-preview-frame');
      expect(htmlFrame).not.toBeNull();
      expect(htmlFrame.getAttribute('sandbox')).toBe('allow-scripts');
      expect(htmlFrame.srcdoc).toContain('<h1>Hi HTML</h1>');

      await editor.openFile('icon.svg');
      editor.el.querySelectorAll('.editor-view-btn')[2].dispatchEvent(new Event('click'));
      const svgFrame = editor.el.querySelector('.editor-preview-frame');
      expect(svgFrame).not.toBeNull();
      expect(svgFrame.getAttribute('sandbox')).toBe('allow-scripts');
      expect(svgFrame.srcdoc).toContain('<svg viewBox="0 0 10 10"></svg>');
    } finally {
      editor.destroy();
    }
  }));

  test('opens supported files in StasiunAI Artifacts from toolbar, binary state, and explorer menu', () => withDOM(async root => {
    const shell = document.createElement('div');
    root.append(shell);
    const opened = [];
    let menuOpts = null;
    const { platform } = makeFakeEditorPlatform({
      '/proj/README.md': '# Doc',
      '/proj/shot.png': 'PNG\x00DATA',
      '/proj/app.js': 'const x = 1;',
    });
    const editor = createCodeEditorWindow({
      shell,
      getPlatform: () => platform,
      openMenu: opts => { menuOpts = opts; return true; },
      onOpenInArtifacts: path => { opened.push(path); return true; },
      loadCoreImpl: () => Promise.reject(new Error('offline')),
    });
    try {
      editor.setConversation({ cwd: '/proj' });
      editor.setOpen(true);
      await waitFor(() => editor.el.querySelectorAll('.editor-tree-row').length === 3, true);

      // Toolbar button hidden for .js, visible for .md
      await editor.openFile('app.js');
      expect(editor.el.querySelector('.editor-artifact-btn').hidden).toBe(true);

      await editor.openFile('README.md');
      const artifactBtn = editor.el.querySelector('.editor-artifact-btn');
      expect(artifactBtn.hidden).toBe(false);
      artifactBtn.dispatchEvent(new Event('click'));
      expect(opened).toEqual(['/proj/README.md']);

      // Unreadable binary image shows "Buka di Artefak" action
      await editor.openFile('shot.png');
      const binaryArtifactBtn = editor.el.querySelector('.editor-unreadable-artifact-btn');
      expect(binaryArtifactBtn.hidden).toBe(false);
      binaryArtifactBtn.dispatchEvent(new Event('click'));
      expect(opened).toEqual(['/proj/README.md', '/proj/shot.png']);

      // File explorer row menu exposes "Buka di Artefak" for .md but not .js
      const mdRow = editor.el.querySelectorAll('.editor-tree-row').find(r => r.dataset.path === 'README.md');
      mdRow.querySelector('.editor-tree-more').dispatchEvent(new Event('click'));
      const openItem = menuOpts.items.find(item => item.icon === 'layers');
      expect(openItem).toBeDefined();
      openItem.onSelect();
      expect(opened).toEqual(['/proj/README.md', '/proj/shot.png', '/proj/README.md']);

      const jsRow = editor.el.querySelectorAll('.editor-tree-row').find(r => r.dataset.path === 'app.js');
      jsRow.querySelector('.editor-tree-more').dispatchEvent(new Event('click'));
      expect(menuOpts.items.find(item => item.icon === 'layers')).toBeUndefined();
    } finally {
      editor.destroy();
    }
  }));

  test('previews valid raster images directly with zoom toggle and keeps Artifacts button visible', () => withDOM(async root => {
    const shell = document.createElement('div');
    root.append(shell);
    const { platform } = makeFakeEditorPlatform({
      '/proj/banner.gif': 'GIF89a123456',
    });
    const editor = createCodeEditorWindow({
      shell,
      getPlatform: () => platform,
      onOpenInArtifacts: () => true,
      loadCoreImpl: () => Promise.reject(new Error('offline')),
    });
    try {
      editor.setConversation({ cwd: '/proj' });
      editor.setOpen(true);
      await editor.openFile('banner.gif');

      const img = editor.el.querySelector('.editor-preview-image');
      expect(img).not.toBeNull();
      expect(img.src.startsWith('data:image/gif;base64,')).toBe(true);
      expect(editor.el.querySelector('.editor-preview-host').hidden).toBe(false);
      expect(editor.el.querySelector('.editor-surface-host').hidden).toBe(true);
      expect(editor.el.querySelector('.editor-view-switch').hidden).toBe(true);
      expect(editor.el.querySelector('.editor-artifact-btn').hidden).toBe(false);

      const zoomBtn = editor.el.querySelector('.editor-image-zoom-btn');
      const stage = editor.el.querySelector('.editor-preview-image-stage');
      zoomBtn.dispatchEvent(new Event('click'));
      expect(stage.className).toContain('is-original-size');
      expect(zoomBtn.getAttribute('aria-pressed')).toBe('true');
    } finally {
      editor.destroy();
    }
  }));

  test('copies/pastes files and folders and copies relative & absolute paths', () => withDOM(async root => {
    const shell = document.createElement('div');
    root.append(shell);
    const copiedTexts = [];
    let menuOpts = null;
    const { platform, files } = makeFakeEditorPlatform({
      '/proj/src/app.js': 'console.log(1);',
      '/proj/README.md': '# Hi',
    });
    const editor = createCodeEditorWindow({
      shell,
      getPlatform: () => platform,
      openMenu: opts => { menuOpts = opts; return true; },
      copyText: async text => { copiedTexts.push(text); return true; },
      loadCoreImpl: () => Promise.reject(new Error('offline')),
    });
    try {
      editor.setConversation({ cwd: '/proj' });
      editor.setOpen(true);
      await waitFor(() => editor.el.querySelectorAll('.editor-tree-row').length === 2, true);

      // Copy relative & absolute path from explorer row menu
      const readmeRow = editor.el.querySelectorAll('.editor-tree-row').find(r => r.dataset.path === 'README.md');
      readmeRow.querySelector('.editor-tree-more').dispatchEvent(new Event('click'));
      menuOpts.items.find(item => item.label === 'Salin path relatif').onSelect();
      menuOpts.items.find(item => item.label === 'Salin path absolut').onSelect();
      await waitFor(() => copiedTexts.length === 2, true);
      expect(copiedTexts).toEqual(['README.md', '/proj/README.md']);

      // Copy relative path from editor toolbar button
      await editor.openFile('README.md');
      editor.el.querySelector('.editor-copy-path-btn').dispatchEvent(new Event('click'));
      await waitFor(() => copiedTexts.length === 3, true);
      expect(copiedTexts[2]).toBe('README.md');

      // Copy file & paste via toolbar button into root
      menuOpts.items.find(item => item.label === 'Salin').onSelect();
      const pasteBtn = editor.el.querySelector('.editor-tool-paste');
      expect(pasteBtn.hidden).toBe(false);
      pasteBtn.dispatchEvent(new Event('click'));
      await waitFor(() => files.has('/proj/README copy.md'), true);

      // Copy folder & paste into root
      const srcRow = editor.el.querySelectorAll('.editor-tree-row').find(r => r.dataset.path === 'src');
      srcRow.querySelector('.editor-tree-more').dispatchEvent(new Event('click'));
      menuOpts.items.find(item => item.label === 'Salin').onSelect();
      pasteBtn.dispatchEvent(new Event('click'));
      await waitFor(() => files.has('/proj/src copy/app.js'), true);
    } finally {
      editor.destroy();
    }
  }));
});
