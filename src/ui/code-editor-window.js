// Code Editor Lite orchestrator: topbar toggle, floating non-modal window, File Explorer,
// multi-tab editor with dirty state, external-conflict detection, and safe internal dialogs.

import { getArtifactKind, getImageMime } from '../core/artifacts.js';
import { onLocaleChange, t } from '../core/i18n/index.js';
import {
  isCredentialPath,
  openInExternalApp,
  readEditableFile,
  readWorkspaceImage,
  saveEditableFile,
} from '../core/workspace-editor.js';
import { manageDialog } from './dialog-lifecycle.js';
import { modeForPath } from './editor-assets.js';
import { createEditorPreview, previewKindForPath } from './editor-preview.js';
import { createEditorSurface } from './editor-surface.js';
import { createEditorTree } from './editor-tree.js';
import { createFloatingWindow } from './floating-window.js';
import { createIcon } from './icons.js';
import { createFileIcon } from './language-icons.js';
import { isInModalDialog } from './right-panel.js';
import { setButtonBusy } from './spinner.js';

const MIN_EXPLORER_WIDTH = 150;
const MAX_EXPLORER_WIDTH = 420;
const DEFAULT_EXPLORER_WIDTH = 220;

function folderLabel(cwd) {
  const clean = String(cwd || '~').replace(/\/+$/, '');
  if (!clean || clean === '~') return '~';
  return clean.split('/').pop() || clean;
}

function isSameOrChild(path, prefix) {
  return path === prefix || path.startsWith(`${prefix}/`);
}

function remapPath(path, oldPrefix, newPrefix) {
  if (path === oldPrefix) return newPrefix;
  if (path.startsWith(`${oldPrefix}/`)) return `${newPrefix}${path.slice(oldPrefix.length)}`;
  return path;
}

function createPromptModal(host) {
  const dialog = document.createElement('dialog');
  dialog.className = 'stasiun-dialog editor-modal-dialog';

  const titleEl = document.createElement('h2');
  titleEl.className = 'dialog-title';

  const form = document.createElement('form');
  form.className = 'editor-modal-form';

  const labelEl = document.createElement('label');
  labelEl.className = 'dialog-label';
  const input = document.createElement('input');
  input.type = 'text';
  input.className = 'panel-input editor-modal-input';
  input.id = 'editor-prompt-input';
  labelEl.setAttribute('for', input.id);

  const errorEl = document.createElement('p');
  errorEl.className = 'panel-status-msg is-error';
  errorEl.setAttribute('role', 'alert');
  errorEl.hidden = true;

  const footer = document.createElement('div');
  footer.className = 'dialog-footer';
  const cancelBtn = document.createElement('button');
  cancelBtn.type = 'button';
  cancelBtn.className = 'btn-secondary';
  const submitBtn = document.createElement('button');
  submitBtn.type = 'submit';
  submitBtn.className = 'btn-primary';
  footer.append(cancelBtn, submitBtn);

  form.append(labelEl, input, errorEl, footer);
  dialog.append(titleEl, form);
  host.appendChild(dialog);

  const ctrl = manageDialog(dialog, titleEl, submitBtn, 'editor-prompt-title');
  /** @type {((value: string) => Promise<void>) | null} */
  let handler = null;

  dialog.addEventListener('close', () => {
    dialog.returnValue = '';
    handler = null;
  });
  cancelBtn.addEventListener('click', () => ctrl.close());
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (!handler || submitBtn.disabled) return;
    const value = input.value.trim();
    errorEl.hidden = true;
    const submitLabel = submitBtn.textContent;
    setButtonBusy(submitBtn, true, t('editor.processing'));
    try {
      await handler(value);
      setButtonBusy(submitBtn, false, submitLabel);
      ctrl.close();
    } catch (err) {
      setButtonBusy(submitBtn, false, submitLabel);
      errorEl.textContent = err instanceof Error && err.message ? err.message : t('editor.error_generic');
      errorEl.hidden = false;
      input.focus?.();
    }
  });

  return ({ title, label, initialValue = '', confirmLabel, onSubmit }) => {
    titleEl.textContent = title;
    labelEl.textContent = label;
    input.value = initialValue;
    cancelBtn.textContent = t('editor.cancel');
    submitBtn.textContent = confirmLabel;
    errorEl.hidden = true;
    handler = onSubmit;
    ctrl.open(input);
    input.select?.();
  };
}

function createConfirmModal(host) {
  const dialog = document.createElement('dialog');
  dialog.className = 'stasiun-dialog editor-modal-dialog';

  const titleEl = document.createElement('h2');
  titleEl.className = 'dialog-title';
  const bodyEl = document.createElement('p');
  bodyEl.className = 'dialog-body';
  const errorEl = document.createElement('p');
  errorEl.className = 'panel-status-msg is-error';
  errorEl.setAttribute('role', 'alert');
  errorEl.hidden = true;

  const footer = document.createElement('div');
  footer.className = 'dialog-footer';
  const cancelBtn = document.createElement('button');
  cancelBtn.type = 'button';
  cancelBtn.className = 'btn-secondary';
  cancelBtn.setAttribute('autofocus', '');
  const confirmBtn = document.createElement('button');
  confirmBtn.type = 'button';
  confirmBtn.className = 'btn-primary';
  footer.append(cancelBtn, confirmBtn);

  dialog.append(titleEl, bodyEl, errorEl, footer);
  host.appendChild(dialog);

  const ctrl = manageDialog(dialog, titleEl, confirmBtn, 'editor-confirm-title');
  /** @type {(() => Promise<void>) | null} */
  let handler = null;

  dialog.addEventListener('close', () => {
    dialog.returnValue = '';
    handler = null;
  });
  cancelBtn.addEventListener('click', () => ctrl.close());
  confirmBtn.addEventListener('click', async () => {
    if (!handler || confirmBtn.disabled) return;
    errorEl.hidden = true;
    const label = confirmBtn.textContent;
    setButtonBusy(confirmBtn, true, t('editor.processing'));
    try {
      await handler();
      setButtonBusy(confirmBtn, false, label);
      ctrl.close();
    } catch (err) {
      setButtonBusy(confirmBtn, false, label);
      errorEl.textContent = err instanceof Error && err.message ? err.message : t('editor.error_generic');
      errorEl.hidden = false;
    }
  });

  return ({ title, body, confirmLabel, danger = false, onConfirm }) => {
    titleEl.textContent = title;
    bodyEl.textContent = body;
    cancelBtn.textContent = t('editor.cancel');
    confirmBtn.textContent = confirmLabel;
    confirmBtn.className = danger ? 'btn-primary is-danger' : 'btn-primary';
    errorEl.hidden = true;
    handler = onConfirm;
    ctrl.open(cancelBtn);
  };
}

/**
 * Create the floating Code Editor Lite window and its topbar toggle button.
 * @param {{
 *   shell: HTMLElement,
 *   getPlatform: () => import('../platform/contract.js').Platform | null,
 *   openMenu?: (opts: any) => boolean,
 *   toast?: (message: string, opts?: { tone?: 'info'|'success'|'warning'|'error' }) => void,
 *   onFilesChanged?: () => void,
 *   onOpenInArtifacts?: (absPath: string) => Promise<boolean> | void,
 *   copyText?: (text: string) => Promise<boolean>,
 *   loadCoreImpl?: () => Promise<any>,
 *   loadModeImpl?: (modeKey: string | null) => Promise<void>,
 * }} opts
 */
export function createCodeEditorWindow(opts) {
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

  const toggleBtn = document.createElement('button');
  toggleBtn.type = 'button';
  toggleBtn.className = 'topbar-panel-btn editor-topbar-btn';
  toggleBtn.setAttribute('aria-expanded', 'false');
  toggleBtn.appendChild(createIcon('code', { size: 16 }));

  const promptDialog = createPromptModal(shell);
  const confirmDialog = createConfirmModal(shell);

  /** @type {ReturnType<typeof createEditorSurface> | null} */
  let surface = null;
  const win = createFloatingWindow(shell, {
    onResize: () => surface?.refresh(),
    onClose: () => syncToggle(),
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

  // Folder-switch dirty banner (shown when chat cwd changes while tabs are dirty)
  const folderBanner = document.createElement('div');
  folderBanner.className = 'editor-banner is-warning';
  folderBanner.hidden = true;
  const folderBannerMsg = document.createElement('span');
  folderBannerMsg.className = 'editor-banner-msg';
  const folderSaveBtn = document.createElement('button');
  folderSaveBtn.type = 'button';
  folderSaveBtn.className = 'panel-btn-primary editor-banner-btn';
  folderSaveBtn.textContent = t('editor.save_and_switch');
  const folderDiscardBtn = document.createElement('button');
  folderDiscardBtn.type = 'button';
  folderDiscardBtn.className = 'panel-btn-ghost editor-banner-btn';
  folderDiscardBtn.textContent = t('editor.discard_and_switch');
  folderBanner.append(folderBannerMsg, folderSaveBtn, folderDiscardBtn);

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
  const copyPathBtn = document.createElement('button');
  copyPathBtn.type = 'button';
  copyPathBtn.className = 'editor-bar-icon-btn editor-copy-path-btn';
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
  const makeViewBtn = (mode, key) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'editor-view-btn';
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
  const openArtifactBtn = document.createElement('button');
  openArtifactBtn.type = 'button';
  openArtifactBtn.className = 'editor-bar-icon-btn editor-artifact-btn';
  openArtifactBtn.title = t('editor.open_in_artifacts');
  openArtifactBtn.setAttribute('aria-label', t('editor.open_in_artifacts'));
  openArtifactBtn.hidden = true;
  openArtifactBtn.appendChild(createIcon('layers', { size: 14 }));
  const wrapBtn = document.createElement('button');
  wrapBtn.type = 'button';
  wrapBtn.className = 'editor-bar-icon-btn';
  wrapBtn.title = t('editor.word_wrap');
  wrapBtn.setAttribute('aria-label', t('editor.word_wrap'));
  wrapBtn.setAttribute('aria-pressed', 'false');
  wrapBtn.appendChild(createIcon('wrap-text', { size: 14 }));
  const openExtBtn = document.createElement('button');
  openExtBtn.type = 'button';
  openExtBtn.className = 'editor-bar-icon-btn';
  openExtBtn.title = t('editor.open_external');
  openExtBtn.setAttribute('aria-label', t('editor.open_external'));
  openExtBtn.appendChild(createIcon('external-link', { size: 14 }));
  const saveBtn = document.createElement('button');
  saveBtn.type = 'button';
  saveBtn.className = 'panel-btn-primary editor-save-btn';
  saveBtn.disabled = true;
  const saveBtnLabel = document.createElement('span');
  saveBtnLabel.textContent = t('editor.save');
  saveBtn.append(createIcon('save', { size: 13 }), saveBtnLabel);
  fileActions.append(viewSwitch, langBadge, fallbackBadge, openArtifactBtn, wrapBtn, openExtBtn, saveBtn);
  fileBar.append(pathWrap, fileActions);

  // External conflict banner
  const conflictBanner = document.createElement('div');
  conflictBanner.className = 'editor-banner is-warning';
  conflictBanner.hidden = true;
  const conflictMsg = document.createElement('span');
  conflictMsg.className = 'editor-banner-msg';
  const conflictReloadBtn = document.createElement('button');
  conflictReloadBtn.type = 'button';
  conflictReloadBtn.className = 'panel-btn-ghost editor-banner-btn';
  conflictReloadBtn.textContent = t('editor.reload_disk');
  const conflictOverwriteBtn = document.createElement('button');
  conflictOverwriteBtn.type = 'button';
  conflictOverwriteBtn.className = 'panel-btn-primary editor-banner-btn';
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
  const unreadableArtifactBtn = document.createElement('button');
  unreadableArtifactBtn.type = 'button';
  unreadableArtifactBtn.className = 'panel-btn-ghost editor-unreadable-artifact-btn';
  unreadableArtifactBtn.textContent = t('editor.open_in_artifacts');
  unreadableArtifactBtn.hidden = true;
  const unreadableOpenBtn = document.createElement('button');
  unreadableOpenBtn.type = 'button';
  unreadableOpenBtn.className = 'panel-btn-primary';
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
  stage.append(emptyState, unreadableState, workspace);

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

  mainEl.append(folderBanner, tabsBar, fileBar, conflictBanner, stage, statusBar);
  layout.append(explorerEl, splitter, mainEl);
  win.body.appendChild(layout);

  /**
   * @typedef {{
   *   relPath: string,
   *   absPath: string,
   *   content: string,
   *   savedContent: string,
   *   baseDigest: string,
   *   unreadable: null|'too-large'|'binary',
   *   imageUrl?: string,
   *   conflict: boolean,
   *   viewMode: 'code'|'split'|'preview',
   * }} OpenTab
   */

  /** @type {OpenTab[]} */
  let tabs = [];
  let activeRelPath = '';
  let activeCwd = '~';
  let pendingCwd = '';
  let lastCursor = { line: 1, col: 1 };
  let explorerHidden = false;
  let explorerWidth = DEFAULT_EXPLORER_WIDTH;
  let wordWrap = false;
  let saving = false;

  const isDirty = tab => !tab.unreadable && !tab.imageUrl && tab.content !== tab.savedContent;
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

  function syncWorkspaceMode(tab, { immediate = false } = {}) {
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
    const mode = kind ? (tab.viewMode || 'code') : 'code';
    workspace.className = `editor-workspace is-mode-${mode}`;
    surfaceHost.hidden = mode === 'preview';
    previewHost.hidden = mode === 'code';
    viewSwitch.hidden = !kind;
    for (const btn of viewBtns) {
      const active = btn.dataset.mode === mode;
      btn.setAttribute('aria-pressed', String(active));
      btn.classList.toggle('is-active', active);
    }
    if (kind && mode !== 'code') {
      const name = tab.relPath.split('/').pop() || tab.relPath;
      preview.update({ kind, content: tab.content, absPath: tab.absPath, name, immediate });
    } else {
      preview.clear();
    }
  }

  function setViewMode(mode) {
    const tab = activeTab();
    if (!tab || tab.unreadable || !previewKindForPath(tab.relPath)) return;
    tab.viewMode = mode;
    syncWorkspaceMode(tab, { immediate: true });
    if (mode !== 'preview') surface.refresh();
  }

  function updateStatusAndBar() {
    const tab = activeTab();
    if (!tab) {
      fileBar.hidden = true;
      conflictBanner.hidden = true;
      emptyState.hidden = false;
      unreadableState.hidden = true;
      workspace.hidden = true;
      viewSwitch.hidden = true;
      openArtifactBtn.hidden = true;
      unreadableArtifactBtn.hidden = true;
      preview.clear();
      saveBtn.disabled = true;
      stateMsg.textContent = '';
      return;
    }
    const name = tab.relPath.split('/').pop() || tab.relPath;
    const canOpenArtifact = Boolean(opts.onOpenInArtifacts && getArtifactKind(tab.relPath));
    fileBar.hidden = false;
    breadcrumb.textContent = tab.relPath;
    breadcrumb.title = tab.relPath;
    langBadge.textContent = tab.imageUrl
      ? (name.includes('.') ? name.split('.').pop().toUpperCase() : 'IMG')
      : modeForPath(name).label;
    openArtifactBtn.hidden = !canOpenArtifact;
    conflictBanner.hidden = !tab.conflict;
    conflictMsg.textContent = t('editor.conflict_msg', { name });
    emptyState.hidden = true;

    if (tab.unreadable) {
      workspace.hidden = true;
      viewSwitch.hidden = true;
      wrapBtn.hidden = false;
      preview.clear();
      unreadableState.hidden = false;
      unreadableArtifactBtn.hidden = !canOpenArtifact;
      unreadableMsg.textContent = t(tab.unreadable === 'too-large' ? 'editor.too_large' : 'editor.binary_file');
      saveBtn.disabled = true;
      stateMsg.textContent = '';
      return;
    }
    unreadableState.hidden = true;
    unreadableArtifactBtn.hidden = true;
    workspace.hidden = false;
    syncWorkspaceMode(tab);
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
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'editor-tab-btn';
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

      const closeBtn = document.createElement('button');
      closeBtn.type = 'button';
      closeBtn.className = 'editor-tab-close';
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
      tab.content = value;
      renderTabs();
      updateStatusAndBar();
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

  function activateTab(relPath) {
    activeRelPath = relPath;
    const tab = activeTab();
    tree.setActiveFile(relPath);
    renderTabs();
    updateStatusAndBar();
    if (tab && !tab.unreadable && !tab.imageUrl) {
      if (tab.viewMode !== 'code' && previewKindForPath(tab.relPath)) {
        syncWorkspaceMode(tab, { immediate: true });
      }
      void surface.setDocument({ content: tab.content, path: tab.relPath });
      if (tab.viewMode !== 'preview') surface.focus();
    }
  }

  async function openFile(relPath) {
    const existing = tabs.find(tab => tab.relPath === relPath);
    if (existing) {
      activateTab(relPath);
      return true;
    }
    const platform = getPlatform();
    if (!platform) return false;
    try {
      if (getImageMime(relPath) && !isCredentialPath(relPath)) {
        try {
          const img = await readWorkspaceImage(platform, activeCwd, relPath);
          if (img) {
            tabs.push({
              relPath: img.relPath,
              absPath: img.path,
              content: '',
              savedContent: '',
              baseDigest: '',
              unreadable: null,
              imageUrl: img.dataUrl,
              conflict: false,
              viewMode: /** @type {'preview'} */ ('preview'),
            });
            activateTab(img.relPath);
            return true;
          }
        } catch (err) {
          if (/kredensial/i.test(String(err?.message || ''))) throw err;
          // Fall through to readEditableFile for invalid/oversized image files.
        }
      }
      const data = await readEditableFile(platform, activeCwd, relPath);
      const tab = {
        relPath: data.relPath,
        absPath: data.path,
        content: data.content,
        savedContent: data.content,
        baseDigest: data.digest,
        unreadable: data.unreadable,
        conflict: false,
        viewMode: /** @type {'code'} */ ('code'),
      };
      tabs.push(tab);
      activateTab(tab.relPath);
      return true;
    } catch (err) {
      opts.toast?.(err instanceof Error && err.message ? err.message : t('editor.error_open'), { tone: 'error' });
      return false;
    }
  }

  async function saveTab(tab, { force = false } = {}) {
    if (!tab || tab.unreadable) return false;
    const platform = getPlatform();
    if (!platform) return false;
    const content = tab.relPath === activeRelPath ? surface.getValue() : tab.content;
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
    return true;
  }

  async function saveActiveTab({ force = false } = {}) {
    const tab = activeTab();
    if (!tab || tab.unreadable || saving || (!force && !isDirty(tab))) return false;
    saving = true;
    updateStatusAndBar();
    try {
      const ok = await saveTab(tab, { force });
      if (ok) opts.toast?.(t('editor.saved_toast', { name: tab.relPath.split('/').pop() }), { tone: 'success' });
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

  async function reloadTabFromDisk(tab) {
    const platform = getPlatform();
    if (!platform || !tab) return;
    try {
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

  function removeTab(relPath) {
    const idx = tabs.findIndex(tab => tab.relPath === relPath);
    if (idx === -1) return;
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

  function closeTab(relPath) {
    const tab = tabs.find(item => item.relPath === relPath);
    if (!tab) return;
    if (!isDirty(tab)) { removeTab(relPath); return; }
    const name = relPath.split('/').pop() || relPath;
    confirmDialog({
      title: t('editor.unsaved_close_title'),
      body: t('editor.unsaved_close_body', { name }),
      confirmLabel: t('editor.discard_changes'),
      danger: true,
      async onConfirm() { removeTab(relPath); },
    });
  }

  function applyRootSwitch(nextCwd) {
    activeCwd = nextCwd || '~';
    pendingCwd = '';
    folderBanner.hidden = true;
    tabs = [];
    activeRelPath = '';
    updateTitle();
    tree.setRoot(activeCwd, { loadNow: win.isOpen() });
    tree.setActiveFile('');
    renderTabs();
    updateStatusAndBar();
  }

  const tree = createEditorTree(explorerEl, {
    getPlatform,
    getCwd: () => activeCwd,
    onOpenFile: openFile,
    onOpenInArtifacts: opts.onOpenInArtifacts,
    onFilesMutated: () => opts.onFilesChanged?.(),
    onRenamed(oldRelPath, newRelPath) {
      for (const tab of tabs) {
        if (isSameOrChild(tab.relPath, oldRelPath)) {
          const prevRel = tab.relPath;
          tab.relPath = remapPath(prevRel, oldRelPath, newRelPath);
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

  function applyExplorerWidth(next) {
    explorerWidth = Math.max(MIN_EXPLORER_WIDTH, Math.min(Math.round(next), MAX_EXPLORER_WIDTH));
    win.el.style?.setProperty?.('--editor-explorer-width', `${explorerWidth}px`);
    surface.refresh();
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
    surface.refresh();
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

  folderSaveBtn.addEventListener('click', async () => {
    const target = pendingCwd;
    for (const tab of tabs.filter(isDirty)) {
      try {
        const ok = await saveTab(tab);
        if (!ok) return;
      } catch (err) {
        opts.toast?.(err instanceof Error && err.message ? err.message : t('editor.error_save'), { tone: 'error' });
        return;
      }
    }
    if (target) applyRootSwitch(target);
  });
  folderDiscardBtn.addEventListener('click', () => {
    if (pendingCwd) applyRootSwitch(pendingCwd);
  });

  win.el.addEventListener('keydown', event => {
    if (event.isComposing) return;
    if ((event.metaKey || event.ctrlKey) && !event.shiftKey && !event.altKey && event.key?.toLowerCase() === 's') {
      event.preventDefault();
      void saveActiveTab();
    }
  });

  function setOpen(next) {
    if (next) {
      win.open();
      tree.setRoot(activeCwd, { loadNow: true });
      surface.refresh();
    } else {
      win.close();
    }
    syncToggle();
  }

  toggleBtn.addEventListener('click', () => setOpen(!win.isOpen()));
  const onGlobalKeydown = event => {
    if (event.defaultPrevented || isInModalDialog(event.target)) return;
    if ((event.metaKey || event.ctrlKey) && event.shiftKey && !event.altKey && event.key?.toLowerCase() === 'e') {
      event.preventDefault();
      if (!event.repeat) setOpen(!win.isOpen());
    }
  };
  window.addEventListener('keydown', onGlobalKeydown, { capture: true });

  const offLocale = onLocaleChange(() => {
    updateTitle();
    syncToggle();
    tree.translate();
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
    cursorEl.textContent = t('editor.cursor_pos', lastCursor);
    fallbackBadge.textContent = t('editor.fallback_badge');
    emptyState.textContent = t('editor.empty_state');
    folderSaveBtn.textContent = t('editor.save_and_switch');
    folderDiscardBtn.textContent = t('editor.discard_and_switch');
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
    isOpen: win.isOpen,
    setOpen,
    toggle: () => setOpen(!win.isOpen()),
    openFile,
    hasDirtyFiles,
    refreshTheme: () => {
      surface.refresh();
      preview.refreshTheme();
    },
    setConversation(conv) {
      const nextCwd = conv?.cwd || '~';
      if (nextCwd === activeCwd) {
        pendingCwd = '';
        folderBanner.hidden = true;
        return;
      }
      if (!hasDirtyFiles()) {
        applyRootSwitch(nextCwd);
        return;
      }
      pendingCwd = nextCwd;
      folderBannerMsg.textContent = t('editor.folder_switch_msg', { folder: folderLabel(nextCwd) });
      folderBanner.hidden = false;
    },
    async onTurnDone(conv) {
      if (!win.isOpen()) return;
      if ((conv?.cwd || '~') !== activeCwd) return;
      await tree.refreshExpanded();
      const platform = getPlatform();
      if (!platform) return;
      for (const tab of tabs) {
        try {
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
              void surface.setDocument({ content: tab.content, path: tab.relPath });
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
      window.removeEventListener('keydown', onGlobalKeydown, { capture: true });
      window.removeEventListener('pointerup', endSplit);
      tree.destroy();
      preview.destroy();
      surface.destroy();
      win.destroy();
    },
  };
}
