import { createUiButton } from './primitives.js';
// Code Editor Lite window for ONE folder: floating non-modal window, File Explorer, multi-tab editor with dirty
// state, external-conflict detection, Git marks and diff, and safe internal dialogs. Several of these can be open
// at once (see code-editor-manager.js); a window never changes folder after it is bound.

import { getArtifactKind, getImageMime } from '../core/artifacts.js';
import { isChatOutputFolder } from '../core/documents/document-location.js';
import { documentKindForPath, isBinaryDocumentKind } from '../core/documents/document-kinds.js';
import { onLocaleChange, t } from '../core/i18n/index.js';
import {
  isCredentialPath,
  openInExternalApp,
  readEditableFile,
  readWorkspaceImage,
  saveEditableFile,
  type UnreadableReason,
} from '../core/workspace-editor.js';
import { modeForPath } from './editor-assets.js';
import { createConfirmModal, createUnsavedDialog } from './editor-dialogs.js';
import { createEditorDiff } from './editor-diff.js';
import { createEditorGit } from './editor-git.js';
import { createEditorPreview, previewKindForPath } from './editor-preview.js';
import { createEditorSurface } from './editor-surface.js';
import { createEditorTree } from './editor-tree.js';
import { BOUNDS_STORAGE_KEY, createFloatingWindow } from './floating-window.js';
import { createIcon } from './icons.js';
import { createFileIcon } from './language-icons.js';
import { createPromptModal } from './prompt-modal.js';
import { createSpinner } from './spinner.js';
import { createDocumentTabs, flushEdits } from './documents/document-tabs.js';
import { isTypingTarget } from './documents/doc-ui.js';
import { isInModalDialog } from './right-panel.js';

const MIN_EXPLORER_WIDTH = 150;
const MAX_EXPLORER_WIDTH = 420;
const DEFAULT_EXPLORER_WIDTH = 220;

function folderLabel(cwd: string) {
  const clean = String(cwd || '~').replace(/\/+$/, '');
  if (!clean || clean === '~') return '~';
  if (isChatOutputFolder(clean)) return t('editor.chat_files');
  return clean.split('/').pop() || clean;
}

function isSameOrChild(path: string, prefix: string) {
  return path === prefix || path.startsWith(`${prefix}/`);
}

function remapPath(path: string, oldPrefix: string, newPrefix: string) {
  if (path === oldPrefix) return newPrefix;
  if (path.startsWith(`${oldPrefix}/`)) return `${newPrefix}${path.slice(oldPrefix.length)}`;
  return path;
}

/** Create the floating Code Editor Lite window and its topbar toggle button. */
export function createCodeEditorWindow(opts: {
  shell: HTMLElement,
  getPlatform: () => import('../platform/contract.js').Platform | null,
  openMenu?: (opts: Parameters<ReturnType<typeof import('./popover.js').createPopover>['openMenu']>[0]) => boolean,
  toast?: (message: string, opts?: { tone?: 'info'|'success'|'warning'|'error' }) => void,
  onFilesChanged?: () => void,
  onOpenInArtifacts?: (absPath: string) => Promise<boolean> | void,
  cwd?: string,
  openLinkedFile?: (root: string, relPath: string) => Promise<boolean>,
  windowSlot?: number,
  titleId?: string,
  registerShortcut?: boolean,
  onOpenChange?: (open: boolean) => void,
  copyText?: (text: string) => Promise<boolean>,
  loadCoreImpl?: typeof import('./editor-assets.js').loadCodeMirrorCore,
  loadModeImpl?: (modeKey: string | null) => Promise<void>,
  pickImage?: (cwd: string) => Promise<Uint8Array|null>,
  loadDocumentLibs?: NonNullable<Parameters<typeof createDocumentTabs>[0]['loadLibs']>,
}) {
  const { shell, getPlatform } = opts;

  const copyText = opts.copyText ?? (async text => {
    try {
      if (!navigator?.clipboard?.writeText) return false;
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      return false;
    }
  });

  const toggleBtn = createUiButton({ variant: 'custom', className: 'topbar-panel-btn editor-topbar-btn' });
  toggleBtn.setAttribute('aria-expanded', 'false');
  toggleBtn.appendChild(createIcon('code', { size: 16 }));

  const promptDialog = createPromptModal(shell, `editor-prompt-${opts.windowSlot ?? 0}`);
  const confirmDialog = createConfirmModal(shell);
  const askUnsaved = createUnsavedDialog(shell);

  let surface: ReturnType<typeof createEditorSurface> | null = null;
  const win = createFloatingWindow(shell, {
    titleId: opts.titleId,
    slot: opts.windowSlot ?? 0,
    storageKey: opts.windowSlot ? `${BOUNDS_STORAGE_KEY}:${opts.windowSlot}` : BOUNDS_STORAGE_KEY,
    onResize: () => surface?.refresh(),
    onClose: () => { syncToggle(); opts.onOpenChange?.(false); },
    // Closing a window with unsaved edits asks first; Cancel keeps the window and every tab as they are.
    onBeforeClose: () => {
      if (!hasDirtyFiles()) return true;
      void closeWindowWithDecision();
      return false;
    },
  });

  const layout = document.createElement('div');
  layout.className = 'editor-split';

  const explorerEl = document.createElement('aside');
  explorerEl.className = 'editor-explorer';

  const splitter = document.createElement('div');
  splitter.className = 'editor-split-resizer';
  splitter.setAttribute('role', 'separator');
  splitter.setAttribute('aria-orientation', 'vertical');
  splitter.setAttribute('aria-label', t('editor.resize_explorer'));

  const mainEl = document.createElement('div');
  mainEl.className = 'editor-main';

  // Open file tabs bar
  const tabsBar = document.createElement('div');
  tabsBar.className = 'editor-tabs';
  tabsBar.setAttribute('role', 'tablist');
  tabsBar.setAttribute('aria-label', t('editor.tabs_aria'));

  // File toolbar / breadcrumb bar
  const fileBar = document.createElement('div');
  fileBar.className = 'editor-filebar';
  fileBar.hidden = true;
  const pathWrap = document.createElement('div');
  pathWrap.className = 'editor-filebar-path';
  const breadcrumb = document.createElement('span');
  breadcrumb.className = 'editor-breadcrumb';
  const copyPathBtn = createUiButton({ variant: 'icon', size: 'sm', className: 'editor-copy-path-btn' });
  copyPathBtn.title = t('editor.copy_rel_path');
  copyPathBtn.setAttribute('aria-label', t('editor.copy_rel_path'));
  copyPathBtn.appendChild(createIcon('copy', { size: 13 }));
  pathWrap.append(breadcrumb, copyPathBtn);
  const fileActions = document.createElement('div');
  fileActions.className = 'editor-filebar-actions';
  const langBadge = document.createElement('span');
  langBadge.className = 'editor-lang-badge';
  const fallbackBadge = document.createElement('span');
  fallbackBadge.className = 'editor-fallback-badge';
  fallbackBadge.textContent = t('editor.fallback_badge');
  fallbackBadge.hidden = true;
  const viewSwitch = document.createElement('div');
  viewSwitch.className = 'editor-view-switch';
  viewSwitch.setAttribute('role', 'group');
  viewSwitch.setAttribute('aria-label', t('editor.view_mode_aria'));
  viewSwitch.hidden = true;
  const makeViewBtn = (mode: OpenTab['viewMode'], key: string) => {
    const btn = createUiButton({ variant: 'custom', className: 'editor-view-btn' });
    btn.dataset.mode = mode;
    btn.textContent = t(key);
    btn.setAttribute('aria-pressed', 'false');
    btn.addEventListener('click', () => setViewMode(mode));
    return btn;
  };
  const viewCodeBtn = makeViewBtn('code', 'editor.view_code');
  const viewSplitBtn = makeViewBtn('split', 'editor.view_split');
  const viewPreviewBtn = makeViewBtn('preview', 'editor.view_preview');
  const viewBtns = [viewCodeBtn, viewSplitBtn, viewPreviewBtn];
  viewSwitch.append(viewCodeBtn, viewSplitBtn, viewPreviewBtn);
  const openArtifactBtn = createUiButton({ variant: 'icon', size: 'sm', className: 'editor-artifact-btn' });
  openArtifactBtn.title = t('editor.open_in_artifacts');
  openArtifactBtn.setAttribute('aria-label', t('editor.open_in_artifacts'));
  openArtifactBtn.hidden = true;
  openArtifactBtn.appendChild(createIcon('layers', { size: 14 }));
  const diffBtn = createUiButton({ variant: 'ghost', size: 'sm', className: 'editor-diff-btn' });
  diffBtn.hidden = true;
  const diffBtnLabel = document.createElement('span');
  diffBtnLabel.textContent = t('editor.diff.open');
  diffBtn.append(createIcon('git-diff', { size: 14 }), diffBtnLabel);
  const wrapBtn = createUiButton({ variant: 'icon', size: 'sm' });
  wrapBtn.title = t('editor.word_wrap');
  wrapBtn.setAttribute('aria-label', t('editor.word_wrap'));
  wrapBtn.setAttribute('aria-pressed', 'false');
  wrapBtn.appendChild(createIcon('wrap-text', { size: 14 }));
  const openExtBtn = createUiButton({ variant: 'icon', size: 'sm' });
  openExtBtn.title = t('editor.open_external');
  openExtBtn.setAttribute('aria-label', t('editor.open_external'));
  openExtBtn.appendChild(createIcon('external-link', { size: 14 }));
  const saveBtn = createUiButton({ variant: 'primary', size: 'sm', className: 'editor-save-btn' });
  saveBtn.disabled = true;
  const saveBtnLabel = document.createElement('span');
  saveBtnLabel.textContent = t('editor.save');
  saveBtn.append(createIcon('save', { size: 13 }), saveBtnLabel);
  const makeDocBtn = (icon: string, key: string) => {
    const btn = createUiButton({ variant: 'icon', size: 'sm', className: 'editor-doc-btn' });
    btn.title = t(key);
    btn.setAttribute('aria-label', t(key));
    btn.appendChild(createIcon(icon, { size: 14 }));
    btn.hidden = true;
    return btn;
  };
  const docUndoBtn = makeDocBtn('undo', 'doc.undo');
  const docRedoBtn = makeDocBtn('redo', 'doc.redo');
  const docSaveAsBtn = createUiButton({ variant: 'secondary', size: 'sm', className: 'editor-doc-saveas-btn' });
  docSaveAsBtn.hidden = true;
  fileActions.append(viewSwitch, langBadge, fallbackBadge, diffBtn, openArtifactBtn, wrapBtn, openExtBtn, docUndoBtn, docRedoBtn, docSaveAsBtn, saveBtn);
  fileBar.append(pathWrap, fileActions);

  // External conflict banner
  const conflictBanner = document.createElement('div');
  conflictBanner.className = 'editor-banner is-warning';
  conflictBanner.hidden = true;
  const conflictMsg = document.createElement('span');
  conflictMsg.className = 'editor-banner-msg';
  const conflictReloadBtn = createUiButton({ variant: 'secondary', size: 'sm', className: 'editor-banner-btn' });
  conflictReloadBtn.textContent = t('editor.reload_disk');
  const conflictOverwriteBtn = createUiButton({ variant: 'primary', size: 'sm', className: 'editor-banner-btn' });
  conflictOverwriteBtn.textContent = t('editor.overwrite_file');
  conflictBanner.append(conflictMsg, conflictReloadBtn, conflictOverwriteBtn);

  // Stage holding empty state, unreadable notice, and editor surface
  const stage = document.createElement('div');
  stage.className = 'editor-stage';
  const emptyState = document.createElement('div');
  emptyState.className = 'editor-empty';
  emptyState.textContent = t('editor.empty_state');
  const unreadableState = document.createElement('div');
  unreadableState.className = 'editor-empty editor-unreadable';
  unreadableState.hidden = true;
  const unreadableMsg = document.createElement('p');
  const unreadableActions = document.createElement('div');
  unreadableActions.className = 'editor-unreadable-actions';
  const unreadableArtifactBtn = createUiButton({ variant: 'secondary', size: 'sm', className: 'editor-unreadable-artifact-btn' });
  unreadableArtifactBtn.textContent = t('editor.open_in_artifacts');
  unreadableArtifactBtn.hidden = true;
  const unreadableOpenBtn = createUiButton({ variant: 'primary', size: 'sm' });
  unreadableOpenBtn.textContent = t('editor.open_external');
  unreadableActions.append(unreadableArtifactBtn, unreadableOpenBtn);
  unreadableState.append(unreadableMsg, unreadableActions);
  const workspace = document.createElement('div');
  workspace.className = 'editor-workspace is-mode-code';
  workspace.hidden = true;
  const surfaceHost = document.createElement('div');
  surfaceHost.className = 'editor-surface-host';
  const previewHost = document.createElement('div');
  previewHost.className = 'editor-preview-host';
  previewHost.hidden = true;
  workspace.append(surfaceHost, previewHost);
  // Document editors (CSV/TSV, Excel, Word, PowerPoint, PDF) mount here.
  const docHost = document.createElement('div');
  docHost.className = 'editor-doc-host';
  docHost.hidden = true;
  stage.append(emptyState, unreadableState, workspace, docHost);

  // Status footer
  const statusBar = document.createElement('div');
  statusBar.className = 'editor-statusbar';
  const cursorEl = document.createElement('span');
  cursorEl.textContent = t('editor.cursor_pos', { line: 1, col: 1 });
  const encodingEl = document.createElement('span');
  encodingEl.textContent = 'UTF-8';
  const stateMsg = document.createElement('span');
  stateMsg.className = 'editor-status-msg';
  statusBar.append(cursorEl, encodingEl, stateMsg);

  // The diff pane takes the place of the editor stage until it is closed.
  const diff = createEditorDiff({
    getPlatform,
    getCwd: () => activeCwd,
    onClose: () => {
      stage.hidden = false;
      surface?.refresh();
      if (!diffBtn.hidden) diffBtn.focus();
    },
  });
  mainEl.append(tabsBar, fileBar, conflictBanner, diff.el, stage, statusBar);
  layout.append(explorerEl, splitter, mainEl);
  win.body.appendChild(layout);

  type OpenTab = {
    relPath: string,
    absPath: string,
    content: string,
    savedContent: string,
    baseDigest: string,
    unreadable: null|UnreadableReason,
    imageUrl?: string,
    conflict: boolean,
    viewMode: 'code'|'split'|'preview',
    doc?: import('./documents/document-tabs.js').DocState,
  };

  let tabs: OpenTab[] = [];
  let activeRelPath = '';
  let activeCwd = opts.cwd || '~';
  // A window belongs to one folder. Without `cwd` it binds to the first chat folder it is given, then stays.
  let bound = Boolean(opts.cwd);
  let lastCursor = { line: 1, col: 1 };
  let explorerHidden = false;
  let explorerWidth = DEFAULT_EXPLORER_WIDTH;
  let wordWrap = false;
  let saving = false;
  let openSeq = 0;
  const openingFiles: Map<string, Promise<string|null>> = new Map();

  const isDirty = (tab: OpenTab) => (tab.doc
    ? Boolean(tab.doc.editor?.isDirty())
    : !tab.unreadable && !tab.imageUrl && tab.content !== tab.savedContent);
  const activeTab = () => tabs.find(tab => tab.relPath === activeRelPath) || null;
  const hasDirtyFiles = () => tabs.some(isDirty);

  function updateTitle() {
    win.setTitle(`${t('editor.title')} · ${folderLabel(activeCwd)}`);
  }

  function syncToggle() {
    const isOpen = win.isOpen();
    const label = `${t(isOpen ? 'editor.close' : 'editor.open')} (⌘⇧E)`;
    toggleBtn.title = label;
    toggleBtn.setAttribute('aria-label', t(isOpen ? 'editor.close' : 'editor.open'));
    toggleBtn.setAttribute('aria-expanded', String(isOpen));
    toggleBtn.classList.toggle('is-active', isOpen);
  }

  function syncWorkspaceMode(tab: OpenTab | null | undefined, { immediate = false } = {}) {
    if (tab?.imageUrl) {
      const name = tab.relPath.split('/').pop() || tab.relPath;
      workspace.className = 'editor-workspace is-mode-preview';
      surfaceHost.hidden = true;
      previewHost.hidden = false;
      viewSwitch.hidden = true;
      wrapBtn.hidden = true;
      preview.update({ kind: 'image', imageUrl: tab.imageUrl, absPath: tab.absPath, name, immediate: true });
      return;
    }
    wrapBtn.hidden = false;
    const kind = tab && !tab.unreadable ? previewKindForPath(tab.relPath) : null;
    const mode = kind && tab ? (tab.viewMode || 'code') : 'code';
    workspace.className = `editor-workspace is-mode-${mode}`;
    surfaceHost.hidden = mode === 'preview';
    previewHost.hidden = mode === 'code';
    viewSwitch.hidden = !kind;
    for (const btn of viewBtns) {
      const active = btn.dataset.mode === mode;
      btn.setAttribute('aria-pressed', String(active));
      btn.classList.toggle('is-active', active);
    }
    if (tab && kind && mode !== 'code') {
      const name = tab.relPath.split('/').pop() || tab.relPath;
      preview.update({ kind, content: tab.content, absPath: tab.absPath, name, immediate });
    } else {
      preview.clear();
    }
  }

  function setViewMode(mode: OpenTab['viewMode']) {
    const tab = activeTab();
    if (!tab || tab.unreadable || !previewKindForPath(tab.relPath)) return;
    tab.viewMode = mode;
    syncWorkspaceMode(tab, { immediate: true });
    if (mode !== 'preview') surface?.refresh();
  }

  function updateStatusAndBar(immediate = false) {
    const tab = activeTab();
    if (!tab) {
      fileBar.hidden = true;
      conflictBanner.hidden = true;
      emptyState.hidden = false;
      unreadableState.hidden = true;
      workspace.hidden = true;
      viewSwitch.hidden = true;
      openArtifactBtn.hidden = true;
      diffBtn.hidden = true;
      unreadableArtifactBtn.hidden = true;
      docHost.hidden = true;
      cursorEl.hidden = false;
      cursorEl.textContent = t('editor.cursor_pos', lastCursor);
      encodingEl.textContent = 'UTF-8';
      syncDocButtons(null);
      preview.clear();
      saveBtn.disabled = true;
      stateMsg.textContent = '';
      return;
    }
    syncDocButtons(tab);
    const name = tab.relPath.split('/').pop() || tab.relPath;
    const canOpenArtifact = Boolean(opts.onOpenInArtifacts && getArtifactKind(tab.relPath) && !documentKindForPath(tab.relPath));
    fileBar.hidden = false;
    breadcrumb.textContent = tab.relPath;
    breadcrumb.title = tab.relPath;
    langBadge.textContent = tab.imageUrl
      ? (name.includes('.') ? name.split('.').at(-1)?.toUpperCase() ?? 'IMG' : 'IMG')
      : modeForPath(name).label;
    openArtifactBtn.hidden = !canOpenArtifact;
    diffBtn.hidden = !gitState.isRepo() || Boolean(tab.imageUrl);
    conflictBanner.hidden = !tab.conflict;
    conflictMsg.textContent = t('editor.conflict_msg', { name });
    emptyState.hidden = true;
    docHost.hidden = !tab.doc;

    if (tab.doc) {
      workspace.hidden = true;
      viewSwitch.hidden = true;
      wrapBtn.hidden = true;
      preview.clear();
      unreadableArtifactBtn.hidden = true;
      unreadableState.hidden = !tab.doc.problem;
      if (tab.doc.problem) {
        docHost.hidden = true;
        unreadableArtifactBtn.hidden = !canOpenArtifact;
        unreadableMsg.textContent = tab.doc.problem;
      }
      langBadge.textContent = tab.doc.kind.toUpperCase();
      const docStatus = tab.doc.editor?.statusText?.() || '';
      cursorEl.hidden = !docStatus;
      cursorEl.textContent = docStatus;
      encodingEl.textContent = isBinaryDocumentKind(tab.doc.kind) ? tab.doc.kind.toUpperCase() : 'UTF-8';
      const blocked = tab.doc.editor?.saveBlockedReason() || '';
      const dirty = isDirty(tab);
      saveBtn.disabled = !tab.doc.editor || !dirty || saving || Boolean(blocked);
      saveBtn.title = blocked || t('editor.save');
      stateMsg.textContent = saving ? t('editor.saving') : blocked ? t('doc.save_blocked_status') : dirty ? t('editor.unsaved') : t('editor.saved');
      return;
    }
    cursorEl.hidden = false;
    cursorEl.textContent = t('editor.cursor_pos', lastCursor);
    encodingEl.textContent = 'UTF-8';
    saveBtn.title = t('editor.save');

    if (tab.unreadable) {
      workspace.hidden = true;
      viewSwitch.hidden = true;
      wrapBtn.hidden = false;
      preview.clear();
      unreadableState.hidden = false;
      unreadableArtifactBtn.hidden = !canOpenArtifact;
      unreadableMsg.textContent = t(
        tab.unreadable === 'too-large'
          ? 'editor.too_large'
          : tab.unreadable === 'encoding'
            ? 'editor.encoding_unsupported'
            : 'editor.binary_file',
      );
      saveBtn.disabled = true;
      stateMsg.textContent = '';
      return;
    }
    unreadableState.hidden = true;
    unreadableArtifactBtn.hidden = true;
    workspace.hidden = false;
    syncWorkspaceMode(tab, { immediate });
    if (tab.imageUrl) {
      saveBtn.disabled = true;
      stateMsg.textContent = t('editor.image_status');
      return;
    }
    const dirty = isDirty(tab);
    saveBtn.disabled = !dirty || saving;
    stateMsg.textContent = saving ? t('editor.saving') : dirty ? t('editor.unsaved') : t('editor.saved');
  }

  function renderTabs() {
    const frag = document.createDocumentFragment();
    for (const tab of tabs) {
      const selected = tab.relPath === activeRelPath;
      const dirty = isDirty(tab);
      const name = tab.relPath.split('/').pop() || tab.relPath;
      const item = document.createElement('div');
      item.className = selected ? 'editor-tab is-active' : 'editor-tab';
      const btn = createUiButton({ variant: 'custom', className: 'editor-tab-btn' });
      btn.dataset.path = tab.relPath;
      btn.setAttribute('role', 'tab');
      btn.setAttribute('aria-selected', String(selected));
      btn.title = tab.relPath;
      const label = document.createElement('span');
      label.className = 'editor-tab-label';
      label.textContent = name;
      btn.append(createFileIcon(name), label);
      if (dirty) {
        const dot = document.createElement('span');
        dot.className = 'editor-tab-dirty';
        dot.setAttribute('aria-label', t('editor.unsaved'));
        dot.textContent = '•';
        btn.appendChild(dot);
      }
      btn.addEventListener('click', () => activateTab(tab.relPath));
      btn.addEventListener('auxclick', event => {
        if (event.button === 1) { event.preventDefault(); closeTab(tab.relPath); }
      });

      const closeBtn = createUiButton({ variant: 'custom', className: 'editor-tab-close' });
      closeBtn.title = t('editor.close_tab', { name });
      closeBtn.setAttribute('aria-label', t('editor.close_tab', { name }));
      closeBtn.appendChild(createIcon('x', { size: 12 }));
      closeBtn.addEventListener('click', event => {
        event.stopPropagation();
        closeTab(tab.relPath);
      });
      item.append(btn, closeBtn);
      frag.appendChild(item);
    }
    tabsBar.replaceChildren(frag);
  }

  const preview = createEditorPreview(previewHost, {
    getPlatform,
    getCwd: () => activeCwd,
  });

  surface = createEditorSurface(surfaceHost, {
    loadCoreImpl: opts.loadCoreImpl,
    loadModeImpl: opts.loadModeImpl,
    onChange(value) {
      const tab = activeTab();
      if (!tab || tab.unreadable) return;
      const wasDirty = isDirty(tab);
      tab.content = value;
      if (wasDirty !== isDirty(tab)) {
        renderTabs();
        updateStatusAndBar();
      } else if (tab.viewMode === 'split') {
        preview.update({
          kind: previewKindForPath(tab.relPath), content: value,
          absPath: tab.absPath, name: tab.relPath.split('/').pop() || tab.relPath,
        });
      }
    },
    onSave: () => void saveActiveTab(),
    onCursorChange({ line, col }) {
      lastCursor = { line, col };
      cursorEl.textContent = t('editor.cursor_pos', lastCursor);
    },
    onFallbackChange(usingFallback) {
      fallbackBadge.hidden = !usingFallback;
    },
  });

  const promptText = ({ title, label, initialValue = '' }: { title: string, label: string, initialValue?: string }) => new Promise<string|null>(resolve => {
    let settled = false;
    const done = (val: string|null) => {
      if (settled) return;
      settled = true;
      resolve(val);
    };
    promptDialog({
      title, label, initialValue, confirmLabel: t('doc.ok'),
      onSubmit: async value => done(typeof value === 'string' ? value : null),
      onClose: () => done(null),
    });
  });

  const pickImage = opts.pickImage;
  const docs = createDocumentTabs({
    getPlatform,
    getCwd: () => activeCwd,
    toast: opts.toast,
    promptText,
    loadLibs: opts.loadDocumentLibs,
    pickImage: pickImage ? () => pickImage(activeCwd) : undefined,
    onChange(tab) {
      renderTabs();
      if (tab.relPath === activeRelPath) updateStatusAndBar();
    },
  });

  function syncDocButtons(tab: OpenTab | null | undefined) {
    const editor = tab?.doc?.editor || null;
    docUndoBtn.hidden = !editor;
    docRedoBtn.hidden = !editor;
    docUndoBtn.disabled = !editor?.canUndo();
    docRedoBtn.disabled = !editor?.canRedo();
    docSaveAsBtn.hidden = !editor?.saveAs;
    docSaveAsBtn.textContent = editor?.saveAs?.label || '';
  }

  function docUndo() {
    const editor = activeTab()?.doc?.editor;
    if (!editor) return;
    flushEdits(editor);
    editor.undo();
  }

  function docRedo() {
    const editor = activeTab()?.doc?.editor;
    if (!editor) return;
    flushEdits(editor);
    editor.redo();
  }

  docUndoBtn.addEventListener('click', docUndo);
  docRedoBtn.addEventListener('click', docRedo);
  docSaveAsBtn.addEventListener('click', async () => {
    const tab = activeTab();
    if (!tab?.doc?.editor) return;
    try {
      const relPath = await docs.saveAs(tab);
      if (!relPath) return;
      opts.onFilesChanged?.();
      void tree.refreshExpanded();
      opts.toast?.(t('doc.saved_as_toast', { name: relPath.split('/').pop() || relPath }), { tone: 'success' });
      await openFile(relPath);
    } catch (err) {
      opts.toast?.(err instanceof Error && err.message ? err.message : t('editor.error_save'), { tone: 'error' });
    }
  });

  function docScroller(editorEl: HTMLElement) {
    return editorEl?.querySelector?.('.doc-grid-scroll')
      || editorEl?.querySelector?.('.doc-page-scroll')
      || editorEl?.querySelector?.('.doc-slide-scroll')
      || null;
  }

  function saveActiveDocScroll() {
    const prev = activeTab();
    if (!prev?.doc?.editor?.el) return;
    const scroller = docScroller(prev.doc.editor.el);
    if (scroller) prev.doc.scroll = { left: scroller.scrollLeft ?? 0, top: scroller.scrollTop ?? 0 };
  }

  function restoreDocView() {
    const tab = activeTab();
    updateStatusAndBar();
    if (tab?.doc?.editor?.el) {
      docHost.replaceChildren(tab.doc.editor.el);
      if (tab.doc.scroll) {
        const scroller = docScroller(tab.doc.editor.el);
        if (scroller) {
          scroller.scrollLeft = tab.doc.scroll.left;
          scroller.scrollTop = tab.doc.scroll.top;
        }
      }
    } else {
      docHost.replaceChildren();
    }
  }

  function showDocLoading(relPath: string) {
    const name = relPath.split('/').pop() || relPath;
    const box = document.createElement('div');
    box.className = 'doc-loading';
    box.setAttribute('role', 'status');
    const label = document.createElement('span');
    label.textContent = `${t('doc.opening')} ${name}`;
    box.append(createSpinner({ size: 16 }), label);
    emptyState.hidden = true;
    unreadableState.hidden = true;
    workspace.hidden = true;
    docHost.hidden = false;
    docHost.replaceChildren(box);
    stateMsg.textContent = t('doc.opening');
  }

  function addTabUnique(tab: OpenTab) {
    const existing = tabs.find(item => item.relPath === tab.relPath);
    if (existing) {
      if (tab.doc) docs.destroy(tab);
      return existing.relPath;
    }
    tabs.push(tab);
    return tab.relPath;
  }

  function activateTab(relPath: string) {
    saveActiveDocScroll();
    diff.hide();
    activeRelPath = relPath;
    const tab = activeTab();
    tree.setActiveFile(relPath);
    renderTabs();
    updateStatusAndBar(true);
    if (tab?.doc) {
      docHost.replaceChildren(...(tab.doc.editor ? [tab.doc.editor.el] : []));
      if (tab.doc.editor?.el && tab.doc.scroll) {
        const scroller = docScroller(tab.doc.editor.el);
        if (scroller) {
          scroller.scrollLeft = tab.doc.scroll.left;
          scroller.scrollTop = tab.doc.scroll.top;
        }
      }
      return;
    }
    if (tab && !tab.unreadable && !tab.imageUrl) {
      void surface?.setDocument({ content: tab.content, path: tab.relPath });
      if (tab.viewMode !== 'preview') surface?.focus();
    }
  }

  async function openFile(relPath: string) {
    const existing = tabs.find(tab => tab.relPath === relPath);
    if (existing) {
      openSeq += 1;
      activateTab(relPath);
      // The file may have changed while this window was closed, when finished turns do not refresh it.
      if (existing.doc) {
        const outcome = await docs.checkExternal(existing).catch(() => 'unchanged');
        if (outcome === 'reloaded' && activeRelPath === relPath) activateTab(relPath);
        else if (outcome === 'conflict' && activeRelPath === relPath) updateStatusAndBar();
      }
      return true;
    }
    const seq = ++openSeq;
    const inflight = openingFiles.get(relPath);
    if (inflight) {
      const targetPath = await inflight;
      if (targetPath && seq === openSeq) activateTab(targetPath);
      return Boolean(targetPath);
    }
    const platform = getPlatform();
    if (!platform) return false;
    const isDoc = docs.isDocument(relPath) && !isCredentialPath(relPath);
    if (isDoc) showDocLoading(relPath);

    const load = (async () => {
      if (isDoc) {
        const tab = await docs.open(relPath);
        return tab ? addTabUnique(tab) : null;
      }
      if (getImageMime(relPath) && !isCredentialPath(relPath)) {
        try {
          const img = await readWorkspaceImage(platform, activeCwd, relPath);
          if (img) {
            return addTabUnique({
              relPath: img.relPath,
              absPath: img.path,
              content: '',
              savedContent: '',
              baseDigest: '',
              unreadable: null,
              imageUrl: img.dataUrl,
              conflict: false,
              viewMode: ('preview' as 'preview'),
            });
          }
        } catch (err) {
          if (/kredensial/i.test(err instanceof Error ? err.message : '')) throw err;
          // Fall through to readEditableFile for invalid/oversized image files.
        }
      }
      const data = await readEditableFile(platform, activeCwd, relPath);
      return addTabUnique({
        relPath: data.relPath,
        absPath: data.path,
        content: data.content,
        savedContent: data.content,
        baseDigest: data.digest,
        unreadable: data.unreadable,
        conflict: false,
        viewMode: ('code' as 'code'),
      });
    })();

    openingFiles.set(relPath, load);
    try {
      const openedPath = await load;
      if (!openedPath) {
        if (seq === openSeq) restoreDocView();
        return false;
      }
      if (seq === openSeq) activateTab(openedPath);
      else renderTabs();
      return true;
    } catch (err) {
      if (seq === openSeq) restoreDocView();
      opts.toast?.(err instanceof Error && err.message ? err.message : t('editor.error_open'), { tone: 'error' });
      return false;
    } finally {
      openingFiles.delete(relPath);
    }
  }

  async function saveTab(tab: OpenTab, { force = false } = {}) {
    if (!tab || tab.unreadable) return false;
    if (tab.doc) {
      const res = await docs.save(tab, { force });
      if (res.conflict) { updateStatusAndBar(); return false; }
      if (res.ok) { opts.onFilesChanged?.(); void gitState.refresh(); }
      return res.ok;
    }
    const platform = getPlatform();
    if (!platform) return false;
    const content = tab.relPath === activeRelPath ? (surface?.getValue() ?? tab.content) : tab.content;
    tab.content = content;
    const res = await saveEditableFile(platform, activeCwd, tab.relPath, content, {
      baseDigest: tab.baseDigest,
      force,
    });
    if (res.conflict) {
      tab.conflict = true;
      updateStatusAndBar();
      return false;
    }
    tab.savedContent = content;
    tab.baseDigest = res.digest || '';
    tab.conflict = false;
    opts.onFilesChanged?.();
    void gitState.refresh();
    return true;
  }

  async function saveActiveTab({ force = false } = {}) {
    const tab = activeTab();
    // Commit a cell or paragraph that is still being typed so it counts as a change.
    if (tab?.doc?.editor) flushEdits(tab.doc.editor);
    if (!tab || tab.unreadable || saving || (!force && !isDirty(tab))) return false;
    saving = true;
    updateStatusAndBar();
    try {
      const ok = await saveTab(tab, { force });
      if (ok) opts.toast?.(t('editor.saved_toast', { name: tab.relPath.split('/').pop() || tab.relPath }), { tone: 'success' });
      return ok;
    } catch (err) {
      opts.toast?.(err instanceof Error && err.message ? err.message : t('editor.error_save'), { tone: 'error' });
      return false;
    } finally {
      saving = false;
      renderTabs();
      updateStatusAndBar();
    }
  }

  async function reloadTabFromDisk(tab: OpenTab|null) {
    const platform = getPlatform();
    if (!platform || !tab) return;
    try {
      if (tab.doc) {
        await docs.reload(tab);
        if (tab.relPath === activeRelPath) activateTab(tab.relPath);
        else { renderTabs(); updateStatusAndBar(); }
        return;
      }
      const data = await readEditableFile(platform, activeCwd, tab.relPath);
      tab.content = data.content;
      tab.savedContent = data.content;
      tab.baseDigest = data.digest;
      tab.unreadable = data.unreadable;
      tab.conflict = false;
      if (tab.relPath === activeRelPath) activateTab(tab.relPath);
      else { renderTabs(); updateStatusAndBar(); }
    } catch (err) {
      opts.toast?.(err instanceof Error && err.message ? err.message : t('editor.error_open'), { tone: 'error' });
    }
  }

  function removeTab(relPath: string) {
    const idx = tabs.findIndex(tab => tab.relPath === relPath);
    if (idx === -1) return;
    docs.destroy(tabs[idx]);
    surface?.dropDocument?.(relPath);
    tabs.splice(idx, 1);
    if (activeRelPath === relPath) {
      const next = tabs[Math.min(idx, tabs.length - 1)];
      activeRelPath = next?.relPath || '';
      if (next) activateTab(next.relPath);
      else { tree.setActiveFile(''); renderTabs(); updateStatusAndBar(); }
    } else {
      renderTabs();
    }
  }

  /** Save one tab, reporting a failure to the user. Resolves false when it was not saved (conflict or error). */
  async function trySave(tab: OpenTab) {
    try {
      return await saveTab(tab);
    } catch (err) {
      opts.toast?.(err instanceof Error && err.message ? err.message : t('editor.error_save'), { tone: 'error' });
      return false;
    }
  }

  /** Closing a tab with unsaved edits offers Save, Discard changes, or Cancel. */
  async function closeTab(relPath: string) {
    const tab = tabs.find(item => item.relPath === relPath);
    if (!tab) return;
    if (tab.doc?.editor) flushEdits(tab.doc.editor);
    if (!isDirty(tab)) { removeTab(relPath); return; }
    const name = relPath.split('/').pop() || relPath;
    const choice = await askUnsaved({
      title: t('editor.unsaved_close_title'),
      body: t('editor.unsaved_close_body', { name }),
    });
    if (choice === 'cancel') return;
    if (choice === 'save' && !await trySave(tab)) return;
    removeTab(relPath);
  }

  /** Closing the window with unsaved edits offers Save all, Discard changes, or Cancel. */
  async function closeWindowWithDecision() {
    for (const tab of tabs) if (tab.doc?.editor) flushEdits(tab.doc.editor);
    const dirty = tabs.filter(isDirty);
    if (!dirty.length) { win.close({ force: true }); return; }
    const choice = await askUnsaved({
      title: t('editor.unsaved_window_title'),
      body: t('editor.unsaved_window_body', { count: dirty.length, folder: folderLabel(activeCwd) }),
      saveLabel: t('editor.save_all'),
    });
    if (choice === 'cancel') return;
    if (choice === 'save') {
      for (const tab of dirty) if (!await trySave(tab)) return;
    } else {
      for (const tab of dirty) removeTab(tab.relPath);
    }
    win.close({ force: true });
  }

  /** Bind an unbound window to a folder once; later calls never move it. */
  function bindFolder(nextCwd?: string | null) {
    if (bound) return;
    bound = true;
    activeCwd = nextCwd || '~';
    updateTitle();
    tree.setRoot(activeCwd, { loadNow: win.isOpen() });
    if (win.isOpen()) void gitState.refresh();
  }

  async function showDiff(relPath: string, mark?: string) {
    const tab = tabs.find(item => item.relPath === relPath);
    stage.hidden = true;
    await diff.show(relPath, { untracked: mark === 'U', unsaved: Boolean(tab && isDirty(tab)) });
  }

  const tree = createEditorTree(explorerEl, {
    getPlatform,
    getCwd: () => activeCwd,
    onOpenFile: openFile,
    onOpenInArtifacts: opts.onOpenInArtifacts,
    onFilesMutated: () => { opts.onFilesChanged?.(); void gitState.refresh(); },
    onRenamed(oldRelPath, newRelPath) {
      for (const tab of tabs) {
        if (isSameOrChild(tab.relPath, oldRelPath)) {
          const prevRel = tab.relPath;
          tab.relPath = remapPath(prevRel, oldRelPath, newRelPath);
          surface.renameDocument?.(prevRel, tab.relPath);
          if (tab.absPath?.endsWith(`/${prevRel}`)) {
            tab.absPath = `${tab.absPath.slice(0, -prevRel.length)}${tab.relPath}`;
          }
        }
      }
      if (activeRelPath && isSameOrChild(activeRelPath, oldRelPath)) {
        activeRelPath = remapPath(activeRelPath, oldRelPath, newRelPath);
        tree.setActiveFile(activeRelPath);
      }
      renderTabs();
      updateStatusAndBar();
    },
    onTrashed(relPath) {
      for (const tab of [...tabs]) {
        if (isSameOrChild(tab.relPath, relPath)) removeTab(tab.relPath);
      }
    },
    toast: opts.toast,
    copyText,
    openMenu: opts.openMenu,
    promptDialog,
    confirmDialog,
  });

  // Keep editor tabs, unsaved buffers and Git state bound to their own root.
  const linkedTrees = new Map<string, { el: HTMLElement, tree: ReturnType<typeof createEditorTree> }>();
  function setLinkedRoots(paths: string[]) {
    if (JSON.stringify([...linkedTrees.keys()]) === JSON.stringify(paths)) return;
    for (const entry of linkedTrees.values()) {
      entry.tree.destroy();
      entry.el.remove();
    }
    linkedTrees.clear();
    explorerEl.classList.toggle('has-linked-roots', paths.length > 0);
    for (const path of paths) {
      const el = document.createElement('section');
      const linked = createEditorTree(el, {
        getPlatform, getCwd: () => path,
        onOpenFile: rel => opts.openLinkedFile?.(path, rel),
        onOpenInArtifacts: opts.onOpenInArtifacts,
        onFilesMutated: opts.onFilesChanged,
        toast: opts.toast, copyText, openMenu: opts.openMenu, promptDialog, confirmDialog,
      });
      el.classList.add('editor-linked-root');
      el.setAttribute('aria-label', path);
      explorerEl.append(el);
      linkedTrees.set(path, { el, tree: linked });
      linked.setRoot(path, { loadNow: win.isOpen() });
    }
  }

  const gitState = createEditorGit({
    getPlatform,
    getCwd: () => activeCwd,
    onChange: marks => {
      tree.setGitMarks(marks);
      updateStatusAndBar();
    },
    onOpenFile: relPath => void openFile(relPath),
    onShowDiff: (relPath, mark) => void showDiff(relPath, mark),
  });
  explorerEl.append(gitState.el);

  function applyExplorerWidth(next: number) {
    explorerWidth = Math.max(MIN_EXPLORER_WIDTH, Math.min(Math.round(next), MAX_EXPLORER_WIDTH));
    win.el.style?.setProperty?.('--editor-explorer-width', `${explorerWidth}px`);
    surface?.refresh();
  }

  // Explorer split resizer
  let splitDragging = false;
  let splitStartX = 0;
  let splitStartW = explorerWidth;
  splitter.addEventListener('pointerdown', event => {
    if (event.button && event.button !== 0) return;
    event.preventDefault();
    splitDragging = true;
    splitStartX = event.clientX ?? 0;
    splitStartW = explorerWidth;
    if (event.pointerId != null && typeof splitter.setPointerCapture === 'function') {
      try { splitter.setPointerCapture(event.pointerId); } catch { /* Synthetic. */ }
    }
  });
  splitter.addEventListener('pointermove', event => {
    if (!splitDragging) return;
    if (event.buttons === 0) { splitDragging = false; return; }
    applyExplorerWidth(splitStartW + ((event.clientX ?? 0) - splitStartX));
  });
  const endSplit = () => { splitDragging = false; };
  splitter.addEventListener('pointerup', endSplit);
  splitter.addEventListener('lostpointercapture', endSplit);
  window.addEventListener('pointerup', endSplit);

  win.toggleExplorerBtn.addEventListener('click', () => {
    explorerHidden = !explorerHidden;
    layout.classList.toggle('is-explorer-hidden', explorerHidden);
    surface?.refresh();
  });

  wrapBtn.addEventListener('click', () => {
    wordWrap = !wordWrap;
    wrapBtn.setAttribute('aria-pressed', String(wordWrap));
    wrapBtn.classList.toggle('is-active', wordWrap);
    surface.setWordWrap(wordWrap);
  });

  const handleOpenExternal = () => {
    const tab = activeTab();
    const platform = getPlatform();
    if (!tab || !platform) return;
    void openInExternalApp(platform, activeCwd, tab.relPath)
      .catch(err => opts.toast?.(err?.message || t('editor.error_open'), { tone: 'error' }));
  };
  const handleOpenInArtifacts = () => {
    const tab = activeTab();
    if (!tab || !opts.onOpenInArtifacts) return;
    if (isDirty(tab)) opts.toast?.(t('editor.artifact_unsaved_note'), { tone: 'info' });
    void opts.onOpenInArtifacts(tab.absPath);
  };
  copyPathBtn.addEventListener('click', () => {
    const tab = activeTab();
    if (!tab) return;
    void copyText(tab.relPath).then(ok => {
      opts.toast?.(t(ok ? 'editor.copied_rel_path' : 'editor.error_copy_path'), { tone: ok ? 'success' : 'error' });
    });
  });
  openArtifactBtn.addEventListener('click', handleOpenInArtifacts);
  unreadableArtifactBtn.addEventListener('click', handleOpenInArtifacts);
  openExtBtn.addEventListener('click', handleOpenExternal);
  unreadableOpenBtn.addEventListener('click', handleOpenExternal);
  saveBtn.addEventListener('click', () => void saveActiveTab());
  conflictReloadBtn.addEventListener('click', () => void reloadTabFromDisk(activeTab()));
  conflictOverwriteBtn.addEventListener('click', () => void saveActiveTab({ force: true }));

  diffBtn.addEventListener('click', () => {
    const tab = activeTab();
    if (tab) void showDiff(tab.relPath, gitState.getMarks().files.get(tab.relPath)?.mark);
  });

  win.el.addEventListener('keydown', event => {
    if (event.isComposing) return;
    if ((event.metaKey || event.ctrlKey) && !event.shiftKey && !event.altKey && event.key?.toLowerCase() === 's') {
      event.preventDefault();
      void saveActiveTab();
      return;
    }
    const tab = activeTab();
    if (tab?.doc?.editor && (event.metaKey || event.ctrlKey) && !event.altKey
      && !isTypingTarget(event.target) && !explorerEl.contains((event.target as Node))) {
      const k = event.key?.toLowerCase();
      if (k === 'z') {
        event.preventDefault();
        if (event.shiftKey) docRedo(); else docUndo();
      } else if (k === 'y' && !event.shiftKey) {
        event.preventDefault();
        docRedo();
      }
    }
  });

  function setOpen(next: boolean) {
    if (next) {
      win.open();
      tree.setRoot(activeCwd, { loadNow: true });
      for (const [path, entry] of linkedTrees) entry.tree.setRoot(path);
      surface?.refresh();
      void gitState.refresh();
      opts.onOpenChange?.(true);
    } else {
      win.close();
    }
    syncToggle();
  }

  toggleBtn.addEventListener('click', () => setOpen(!win.isOpen()));
  const onGlobalKeydown = (event: KeyboardEvent) => {
    if (event.defaultPrevented || isInModalDialog(event.target)) return;
    if ((event.metaKey || event.ctrlKey) && event.shiftKey && !event.altKey && event.key?.toLowerCase() === 'e') {
      event.preventDefault();
      if (!event.repeat) setOpen(!win.isOpen());
    }
  };
  const shortcut = opts.registerShortcut ?? true;
  if (shortcut) window.addEventListener('keydown', onGlobalKeydown, { capture: true });

  const offLocale = onLocaleChange(() => {
    updateTitle();
    syncToggle();
    tree.translate();
    for (const entry of linkedTrees.values()) entry.tree.translate();
    wrapBtn.title = t('editor.word_wrap');
    wrapBtn.setAttribute('aria-label', t('editor.word_wrap'));
    viewSwitch.setAttribute('aria-label', t('editor.view_mode_aria'));
    viewCodeBtn.textContent = t('editor.view_code');
    viewSplitBtn.textContent = t('editor.view_split');
    viewPreviewBtn.textContent = t('editor.view_preview');
    copyPathBtn.title = t('editor.copy_rel_path');
    copyPathBtn.setAttribute('aria-label', t('editor.copy_rel_path'));
    openArtifactBtn.title = t('editor.open_in_artifacts');
    openArtifactBtn.setAttribute('aria-label', t('editor.open_in_artifacts'));
    unreadableArtifactBtn.textContent = t('editor.open_in_artifacts');
    openExtBtn.title = t('editor.open_external');
    openExtBtn.setAttribute('aria-label', t('editor.open_external'));
    splitter.setAttribute('aria-label', t('editor.resize_explorer'));
    tabsBar.setAttribute('aria-label', t('editor.tabs_aria'));
    saveBtnLabel.textContent = t('editor.save');
    for (const [btn, key] of ([[docUndoBtn, 'doc.undo'], [docRedoBtn, 'doc.redo']] as [HTMLButtonElement, string][])) {
      btn.title = t(key);
      btn.setAttribute('aria-label', t(key));
    }
    cursorEl.textContent = t('editor.cursor_pos', lastCursor);
    fallbackBadge.textContent = t('editor.fallback_badge');
    emptyState.textContent = t('editor.empty_state');
    diffBtnLabel.textContent = t('editor.diff.open');
    diff.translate();
    gitState.translate();
    conflictReloadBtn.textContent = t('editor.reload_disk');
    conflictOverwriteBtn.textContent = t('editor.overwrite_file');
    unreadableOpenBtn.textContent = t('editor.open_external');
    renderTabs();
    updateStatusAndBar();
  });

  updateTitle();
  syncToggle();
  updateStatusAndBar();

  return {
    el: win.el,
    toggleBtn,
    setLinkedRoots,
    isOpen: win.isOpen,
    setOpen,
    toggle: () => setOpen(!win.isOpen()),
    openFile,
    hasDirtyFiles,
    refreshTheme: () => {
      surface?.refresh();
      preview.refreshTheme();
    },
    /** Binds a window that has no folder yet to this chat's folder. A bound window never changes folder. */
    setConversation(conv: { cwd?: string | null } | null) {
      bindFolder(conv?.cwd || '~');
    },
    getCwd: () => activeCwd,
    tabCount: () => tabs.length,
    refreshGit: () => gitState.refresh(),
    async onTurnDone(conv: { cwd?: string | null } | null) {
      if (!win.isOpen()) return;
      if ((conv?.cwd || '~') !== activeCwd) return;
      await Promise.all([tree.refreshExpanded(), ...[...linkedTrees.values()].map(entry => entry.tree.refreshExpanded())]);
      void gitState.refresh();
      const platform = getPlatform();
      if (!platform) return;
      for (const tab of tabs) {
        try {
          if (tab.doc) {
            const outcome = await docs.checkExternal(tab);
            if (outcome === 'reloaded' && tab.relPath === activeRelPath) activateTab(tab.relPath);
            continue;
          }
          if (tab.imageUrl) {
            const img = await readWorkspaceImage(platform, activeCwd, tab.relPath);
            if (img && img.dataUrl !== tab.imageUrl) tab.imageUrl = img.dataUrl;
            continue;
          }
          const data = await readEditableFile(platform, activeCwd, tab.relPath);
          if (data.digest === tab.baseDigest && data.unreadable === tab.unreadable) continue;
          if (!isDirty(tab)) {
            tab.content = data.content;
            tab.savedContent = data.content;
            tab.baseDigest = data.digest;
            tab.unreadable = data.unreadable;
            tab.conflict = false;
            if (tab.relPath === activeRelPath && !tab.unreadable) {
              void surface?.setDocument({ content: tab.content, path: tab.relPath });
            }
          } else {
            tab.conflict = true;
          }
        } catch {
          // File may have been deleted externally; save will flag conflict.
        }
      }
      renderTabs();
      updateStatusAndBar();
    },
    destroy() {
      offLocale();
      if (shortcut) window.removeEventListener('keydown', onGlobalKeydown, { capture: true });
      for (const tab of tabs) docs.destroy(tab);
      gitState.destroy();
      window.removeEventListener('pointerup', endSplit);
      tree.destroy();
      for (const entry of linkedTrees.values()) entry.tree.destroy();
      preview.destroy();
      surface.destroy();
      promptDialog.destroy?.();
      confirmDialog.destroy?.();
      askUnsaved.destroy();
      win.destroy();
    },
  };
}
