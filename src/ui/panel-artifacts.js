import { panelLabel } from './panel-language.js';
import { t } from '../core/i18n/index.js';
// Artifacts tab: step & Antigravity artifact discovery, version history, sandboxed previews, and local web preview.

import {
  checkedArtifactPath,
  collectConversationArtifacts,
  getArtifactKind,
  isTextArtifactKind,
  normalizePath,
  snapshotArtifactVersion,
  validateLocalPreviewUrl,
} from '../core/artifacts.js';
import { documentKindForPath } from '../core/documents/document-kinds.js';
import { isCredentialPath } from '../core/workspace-editor.js';
import { createIcon } from './icons.js';
import { createFileIcon } from './language-icons.js';
import { createArtifactFrame, createDocumentNote, openArtifact, renderFilePreview } from './artifact-preview.js';
import { createSpinner } from './spinner.js';
import { createArtifactViewer } from './artifact-viewer.js';

/**
 * Create the Artifact tab view.
 * @param {HTMLElement} container
 * @param {{
 *   getPlatform: () => import('../platform/contract.js').Platform | null,
 *   onItemsChange?: (items: import('../core/artifacts.js').ArtifactItem[]) => void,
 *   onOpenDocument?: (absPath: string) => Promise<boolean | 'denied'> | boolean,
 * }} opts
 */
export function createArtifactsTab(container, opts) {
  const doc = container.ownerDocument ?? document;
  container.className = 'panel-tab-view panel-artifacts';

  // Toolbar: the local web preview is opt-in, so the artifact list owns the tab by default.
  const toolbar = doc.createElement('div');
  toolbar.className = 'panel-toolbar';
  const toolbarTitle = doc.createElement('span');
  toolbarTitle.className = 'panel-toolbar-title';
  panelLabel(toolbarTitle, 'textContent', 'panel.static.7');
  const toolbarActions = doc.createElement('div');
  toolbarActions.className = 'panel-toolbar-actions';
  const webToggle = doc.createElement('button');
  webToggle.type = 'button';
  webToggle.className = 'panel-icon-btn artifact-web-toggle';
  panelLabel(webToggle, 'title', 'panel.static.8');
  panelLabel(webToggle, 'aria-label', 'panel.static.8');
  webToggle.setAttribute('aria-expanded', 'false');
  webToggle.append(createIcon('globe', { size: 14 }));
  toolbarActions.append(webToggle);
  toolbar.append(toolbarTitle, toolbarActions);

  // Local web preview bar (only http://localhost / http://127.0.0.1, see validateLocalPreviewUrl)
  const previewBar = doc.createElement('form');
  previewBar.className = 'artifact-url-bar';
  previewBar.hidden = true;

  const urlIcon = createIcon('globe', { size: 14, className: 'artifact-url-icon' });

  const urlInput = doc.createElement('input');
  urlInput.type = 'text';
  urlInput.className = 'panel-input artifact-url-input';
  urlInput.placeholder = 'http://localhost:3000';
  panelLabel(urlInput, 'aria-label', 'panel.static.9');

  const urlGoBtn = doc.createElement('button');
  urlGoBtn.type = 'submit';
  urlGoBtn.className = 'panel-btn-ghost';
  panelLabel(urlGoBtn, 'textContent', 'panel.static.10');

  const urlReloadBtn = doc.createElement('button');
  urlReloadBtn.type = 'button';
  urlReloadBtn.className = 'panel-icon-btn';
  panelLabel(urlReloadBtn, 'aria-label', 'panel.static.11');
  panelLabel(urlReloadBtn, 'title', 'panel.static.2');
  urlReloadBtn.hidden = true;
  urlReloadBtn.appendChild(createIcon('refresh', { size: 14 }));

  const urlCloseBtn = doc.createElement('button');
  urlCloseBtn.type = 'button';
  urlCloseBtn.className = 'panel-icon-btn';
  panelLabel(urlCloseBtn, 'title', 'panel.static.12');
  panelLabel(urlCloseBtn, 'aria-label', 'panel.static.12');
  urlCloseBtn.appendChild(createIcon('x', { size: 14 }));

  previewBar.append(urlIcon, urlInput, urlGoBtn, urlCloseBtn);

  const urlError = doc.createElement('p');
  urlError.className = 'panel-status-msg is-error';
  urlError.hidden = true;

  // Artifact list
  const listWrap = doc.createElement('div');
  listWrap.className = 'artifact-list-wrap';

  const listEl = doc.createElement('ul');
  listEl.className = 'artifact-list';
  listEl.setAttribute('role', 'list');

  const emptyEl = doc.createElement('div');
  emptyEl.className = 'panel-empty';
  panelLabel(emptyEl, 'textContent', 'panel.static.13');

  listWrap.appendChild(listEl);

  const viewer = createArtifactViewer(urlReloadBtn);
  const { pane: previewPane, title: previewTitle, versionSelect, openAppBtn, finderBtn, body: previewBody } = viewer;
  container.replaceChildren(toolbar, previewBar, urlError, listWrap, emptyEl, previewPane);

  /** @type {import('./state.js').Conversation | null} */
  let activeConv = null;
  let activeConversationId = '';
  let activeCwd = '~';
  let scope = { cwd: '~', home: '' };
  /** @type {import('../core/artifacts.js').ArtifactItem[]} */
  let items = [];
  /** @type {Map<string, import('../core/artifacts.js').ArtifactItem>} */
  const openedWorkspace = new Map();
  let selectedPath = '';
  // 'opened' while the selected document shows in the Editor window, 'denied' when the user refused access to
  // its folder. The panel then only shows a note.
  let documentStatus = '';
  let activeLocalUrl = '';
  let previewSeq = 0;
  let refreshSeq = 0;

  /**
   * Per-conversation version history:
   * Map<convId, Map<filePath, Array<{ version: number, snapshotPath: string|null, content?: string }>>>
   */
  const historyByConv = new Map();

  function getHistory(convId, filePath) {
    if (!convId || !filePath) return [];
    return historyByConv.get(convId)?.get(filePath) || [];
  }

  function recordVersion(convId, filePath, entry) {
    if (!historyByConv.has(convId)) historyByConv.set(convId, new Map());
    const convMap = historyByConv.get(convId);
    if (!convMap.has(filePath)) convMap.set(filePath, []);
    convMap.get(filePath).push(entry);
  }

  function renderLocalWebPreview(url) {
    activeLocalUrl = url;
    selectedPath = '';
    urlReloadBtn.hidden = false;
    urlError.hidden = true;
    viewer.show();
    previewTitle.textContent = url;
    versionSelect.hidden = true;
    openAppBtn.hidden = true;
    finderBtn.hidden = true;

    previewSeq++;
    previewTitle.title = url;
    previewBody.replaceChildren(createArtifactFrame(`Pratinjau web lokal ${url}`, { url }));
    renderList();
  }

  function populateVersions(filePath, selectedVersion = 'latest') {
    // Binary documents are recorded without a copy, so only versions with content can be picked.
    const versions = getHistory(activeConv?.id, filePath).filter(v => v.snapshotPath || !documentKindForPath(filePath));
    if (!versions.length) {
      versionSelect.hidden = true;
      versionSelect.replaceChildren();
      return;
    }
    versionSelect.hidden = false;
    const frag = doc.createDocumentFragment();
    const latestOpt = doc.createElement('option');
    latestOpt.value = 'latest';
    panelLabel(latestOpt, 'textContent', 'panel.static.14');
    frag.appendChild(latestOpt);

    for (let i = versions.length - 1; i >= 0; i -= 1) {
      const v = versions[i];
      const opt = doc.createElement('option');
      opt.value = String(v.version);
      opt.textContent = `v${v.version}`;
      frag.appendChild(opt);
    }
    versionSelect.replaceChildren(frag);
    versionSelect.value = versions.some(v => String(v.version) === selectedVersion) ? selectedVersion : 'latest';
  }

  async function selectedSnapshot(platform, path, versionKey) {
    const versions = getHistory(activeConv?.id, path);
    if (versionKey === 'latest') {
      return versions.length && !(await platform.fs.exists(path)) ? versions.at(-1)?.snapshotPath : null;
    }
    return versions.find(version => String(version.version) === versionKey)?.snapshotPath;
  }

  /** Show the header and a loading row for an item; the returned number identifies this preview. */
  function beginPreview(item) {
    activeLocalUrl = '';
    urlReloadBtn.hidden = true;
    viewer.show();
    previewTitle.textContent = item.name;
    previewTitle.title = item.path;
    openAppBtn.hidden = false;
    finderBtn.hidden = false;

    const seq = ++previewSeq;
    const loading = doc.createElement('div');
    loading.className = 'panel-loading-row';
    loading.append(createSpinner({ size: 13 }), Object.assign(doc.createElement('span'), { textContent: t('panel.remaining.0') }));
    previewBody.replaceChildren(loading);
    return seq;
  }

  /** Show the latest version: documents open straight in their editor, other kinds in the panel. */
  async function showLatest(item) {
    documentStatus = '';
    if (opts.onOpenDocument && documentKindForPath(item.path)) {
      const seq = beginPreview(item);
      const result = await Promise.resolve(opts.onOpenDocument(item.path)).catch(() => false);
      if (seq !== previewSeq || typeof document === 'undefined') return;
      documentStatus = result === 'denied' ? 'denied' : result ? 'opened' : '';
    }
    await renderArtifactPreview(item);
  }

  async function renderArtifactPreview(item, versionKey = 'latest') {
    const platform = opts.getPlatform();
    if (!platform || !item) return;
    const seq = beginPreview(item);

    try {
      const snapshotPath = await selectedSnapshot(platform, item.path, versionKey);
      if (seq !== previewSeq || typeof document === 'undefined') return;
      const preview = documentStatus && versionKey === 'latest' && !snapshotPath
        ? createDocumentNote(t(documentStatus === 'denied' ? 'panel.document.denied' : 'panel.document.opened'))
        : await renderFilePreview(platform, item, snapshotPath, { ...scope, projectRoot: item.projectRoot }, () => openSelected(false));
      if (seq === previewSeq) previewBody.replaceChildren(preview);
    } catch (err) {
      if (seq === previewSeq) showPreviewError(err);
    }
  }

  function showPreviewError(err) {
    const message = doc.createElement('div');
    message.className = 'panel-empty is-error';
    message.textContent = err?.message || t('panel.remaining.1');
    previewBody.replaceChildren(message);
  }

  async function openSelected(reveal) {
    const platform = opts.getPlatform();
    if (!platform || !selectedPath) return;
    const seq = previewSeq;
    try {
      const item = items.find(candidate => candidate.path === selectedPath);
      if (!item) return;
      const snapshotPath = await selectedSnapshot(platform, item.path, versionSelect.value || 'latest');
      if (seq === previewSeq) {
        await openArtifact(platform, snapshotPath || item.path, { ...scope, projectRoot: item.projectRoot }, reveal);
      }
    } catch (err) {
      if (seq === previewSeq) showPreviewError(err);
    }
  }

  function selectArtifact(path) {
    const item = items.find(candidate => candidate.path === path);
    if (!item) return;
    selectedPath = path;
    populateVersions(path);
    renderList();
    void showLatest(item);
  }

  function renderList() {
    listWrap.hidden = items.length === 0;
    emptyEl.hidden = items.length > 0 || Boolean(activeLocalUrl);
    const frag = doc.createDocumentFragment();
    for (const item of items) {
      const li = doc.createElement('li');
      li.className = item.path === selectedPath ? 'artifact-row is-selected' : 'artifact-row';

      const btn = doc.createElement('button');
      btn.type = 'button';
      btn.className = 'artifact-row-btn';
      btn.title = item.path;

      const nameEl = doc.createElement('span');
      nameEl.className = 'artifact-row-name';
      nameEl.textContent = item.name;

      const tagEl = doc.createElement('span');
      tagEl.className = 'artifact-row-tag';
      tagEl.textContent = item.source === 'antigravity' ? 'Antigravity' : item.source === 'codex' ? 'Codex' : (documentKindForPath(item.path) ?? item.kind).toUpperCase();

      btn.append(createFileIcon(item.name), nameEl, tagEl);
      btn.addEventListener('click', () => selectArtifact(item.path));

      li.appendChild(btn);
      frag.appendChild(li);
    }
    listEl.replaceChildren(frag);
  }

  async function refresh(conv = activeConv) {
    activeConv = conv;
    const seq = ++refreshSeq;
    const platform = opts.getPlatform();
    if (!platform || !conv) {
      items = [];
      opts.onItemsChange?.(items);
      renderList();
      if (!activeLocalUrl) viewer.hide();
      return;
    }

    try {
      const collected = await collectConversationArtifacts(platform, conv);
      const workspace = conv.persisted && opts.getWorkspace?.();
      const saved = workspace ? await workspace.list(conv.id, collected.home).catch(() => null) : null;
      if (typeof document === 'undefined' || seq !== refreshSeq || conv !== activeConv) return;
      scope = { cwd: collected.cwd, home: collected.home };
      if (saved) {
        historyByConv.delete(conv.id);
        const combined = new Map(collected.items.map(item => [item.path, item]));
        for (const row of saved) {
          recordVersion(conv.id, row.path, row);
          const existing = combined.get(row.path);
          combined.set(row.path, {
            ...existing, path: row.path, projectRoot: row.projectRoot, kind: row.kind,
            name: row.path.split('/').at(-1),
          });
        }
        items = [...combined.values()];
      } else items = collected.items;
      if (openedWorkspace.size) {
        const present = new Set(items.map(item => item.path));
        for (const extra of openedWorkspace.values()) {
          if (!present.has(extra.path)) items = [...items, extra];
        }
      }
      opts.onItemsChange?.(items);
      renderList();

      if (selectedPath) {
        const current = items.find((i) => i.path === selectedPath);
        if (current) {
          populateVersions(current.path, versionSelect.value);
        } else {
          selectedPath = '';
          previewSeq++;
          previewBody.replaceChildren();
          if (!activeLocalUrl) viewer.hide();
        }
      }
    } catch {
      if (typeof document === 'undefined' || seq !== refreshSeq || conv !== activeConv) return;
      items = [];
      opts.onItemsChange?.(items);
      renderList();
    }
  }

  async function onTurnDone(conv) {
    const platform = opts.getPlatform();
    if (!platform || !conv) return;
    const workspace = conv.persisted && opts.getWorkspace?.();
    if (workspace) {
      await workspace.capture(conv);
      if (conv === activeConv && typeof document !== 'undefined') await refreshFinishedConversation(conv);
      return;
    }
    const collected = await collectConversationArtifacts(platform, conv).catch(() => null);
    if (!collected) return;
    const { items: candidates, cwd, home } = collected;
    for (const item of candidates) {
      const hist = getHistory(conv.id, item.path);
      const nextVer = hist.length + 1;
      try {
        if (!isTextArtifactKind(item.kind) && hist.length) continue;
        const snap = await snapshotArtifactVersion(platform, {
          conversationId: conv.id, filePath: item.path, version: nextVer, cwd, home,
          previousContent: hist.at(-1)?.content,
        });
        if (snap) recordVersion(conv.id, item.path, snap);
      } catch {
        // A missing or out-of-scope file cannot be snapshotted.
      }
    }

    if (typeof document !== 'undefined' && conv === activeConv) await refreshFinishedConversation(conv);
  }

  async function refreshFinishedConversation(conv) {
    await refresh(conv);
    if (conv !== activeConv || typeof document === 'undefined') return;
    const current = items.find(i => i.path === selectedPath);
    if (current && (versionSelect.hidden || versionSelect.value === 'latest')) void renderArtifactPreview(current);
  }

  /** Show or hide the web preview bar; showing it puts the cursor in the URL field. */
  function setWebBar(visible) {
    previewBar.hidden = !visible;
    webToggle.setAttribute('aria-expanded', String(visible));
    if (visible) urlInput.focus();
  }

  webToggle.addEventListener('click', () => setWebBar(previewBar.hidden));

  urlCloseBtn.addEventListener('click', () => {
    setWebBar(false);
    if (!activeLocalUrl) return;
    // Closing the bar also drops its preview; a selected artifact stays where it is.
    activeLocalUrl = '';
    urlReloadBtn.hidden = true;
    previewSeq++;
    previewBody.replaceChildren();
    if (!selectedPath) viewer.hide();
    renderList();
  });

  previewBar.addEventListener('submit', (event) => {
    event.preventDefault();
    const valid = validateLocalPreviewUrl(urlInput.value);
    if (!valid) {
      urlError.textContent = t('panel.static.15');
      urlError.hidden = false;
      return;
    }
    urlInput.value = valid;
    renderLocalWebPreview(valid);
  });

  urlReloadBtn.addEventListener('click', () => {
    if (activeLocalUrl) renderLocalWebPreview(activeLocalUrl);
  });

  versionSelect.addEventListener('change', () => {
    const current = items.find((i) => i.path === selectedPath);
    if (!current) return;
    if (versionSelect.value === 'latest') void showLatest(current);
    else void renderArtifactPreview(current, versionSelect.value);
  });

  openAppBtn.addEventListener('click', () => void openSelected(false));
  finderBtn.addEventListener('click', () => void openSelected(true));

  return {
    selectArtifact,
    /** Refresh the list (the file may be new), then show it. Resolves false when it is not an allowed artifact. */
    async openPath(path) {
      if (activeConv) await refresh(activeConv);
      if (!items.some(item => item.path === path)) return false;
      selectArtifact(path);
      return true;
    },
    /** Open a validated workspace file directly in the Artifacts viewer (e.g. from Code Editor Lite). */
    async openWorkspaceFile(filePath) {
      const platform = opts.getPlatform();
      if (!platform || !filePath || isCredentialPath(filePath)) return false;
      const kind = getArtifactKind(filePath);
      if (!kind) return false;
      const conv = activeConv;
      const conversationId = activeConversationId;
      const folder = activeCwd;
      try {
        const home = normalizePath(await platform.fs.home());
        const cwd = normalizePath(folder, home);
        const nextScope = { cwd, home };
        const canonical = await checkedArtifactPath(platform, filePath, nextScope, { file: true });
        if (conv !== activeConv || conversationId !== activeConversationId || folder !== activeCwd) return false;
        if (getArtifactKind(canonical) !== kind || isCredentialPath(canonical)) return false;
        scope = nextScope;
        const item = { path: canonical, name: canonical.split('/').pop() || canonical, kind, source: 'workspace' };
        openedWorkspace.set(canonical, item);
        if (!items.some(existing => existing.path === canonical)) {
          items = [...items, item];
          opts.onItemsChange?.(items);
        }
        selectArtifact(canonical);
        return true;
      } catch {
        return false;
      }
    },
    focusWebPreview: () => setWebBar(true),
    setConversation(conv, { refreshNow = true } = {}) {
      const id = conv?.id ?? '';
      const cwd = conv?.cwd || '~';
      const switched = id !== activeConversationId || cwd !== activeCwd;
      activeConv = conv;
      activeConversationId = id;
      activeCwd = cwd;
      if (switched) {
        previewSeq++;
        refreshSeq++;
        openedWorkspace.clear();
        items = [];
        opts.onItemsChange?.(items);
        selectedPath = '';
        activeLocalUrl = '';
        urlReloadBtn.hidden = true;
        viewer.hide();
        previewBody.replaceChildren();
        renderList();
      }
      if (refreshNow) void refresh(conv);
    },
    onShow() {
      void refresh(activeConv);
    },
    onHide: viewer.restore,
    onTurnDone,
    refresh,
  };
}
