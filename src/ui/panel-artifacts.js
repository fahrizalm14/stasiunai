// Artifacts tab: step & Antigravity artifact discovery, version history, sandboxed previews, and local web preview.

import {
  collectConversationArtifacts,
  isTextArtifactKind,
  snapshotArtifactVersion,
  validateLocalPreviewUrl,
} from '../core/artifacts.js';
import { createIcon } from './icons.js';
import { createArtifactFrame, openArtifact, renderFilePreview } from './artifact-preview.js';
import { createSpinner } from './spinner.js';

/**
 * Create the Artifact tab view.
 * @param {HTMLElement} container
 * @param {{
 *   getPlatform: () => import('../platform/contract.js').Platform | null,
 *   onCountChange?: (count: number) => void,
 * }} opts
 */
export function createArtifactsTab(container, opts) {
  container.className = 'panel-tab-view panel-artifacts';

  // Local web preview bar
  const previewBar = document.createElement('form');
  previewBar.className = 'artifact-url-bar';

  const urlIcon = createIcon('globe', { size: 14, className: 'artifact-url-icon' });

  const urlInput = document.createElement('input');
  urlInput.type = 'text';
  urlInput.className = 'panel-input artifact-url-input';
  urlInput.placeholder = 'http://localhost:3000';
  urlInput.setAttribute('aria-label', 'URL pratinjau web lokal');

  const urlGoBtn = document.createElement('button');
  urlGoBtn.type = 'submit';
  urlGoBtn.className = 'panel-btn-ghost';
  urlGoBtn.textContent = 'Buka';

  const urlReloadBtn = document.createElement('button');
  urlReloadBtn.type = 'button';
  urlReloadBtn.className = 'panel-icon-btn';
  urlReloadBtn.setAttribute('aria-label', 'Muat ulang pratinjau');
  urlReloadBtn.title = 'Muat ulang';
  urlReloadBtn.hidden = true;
  urlReloadBtn.appendChild(createIcon('refresh', { size: 14 }));

  previewBar.append(urlIcon, urlInput, urlGoBtn, urlReloadBtn);

  const urlError = document.createElement('p');
  urlError.className = 'panel-status-msg is-error';
  urlError.hidden = true;

  // Artifact list
  const listWrap = document.createElement('div');
  listWrap.className = 'artifact-list-wrap';

  const listEl = document.createElement('ul');
  listEl.className = 'artifact-list';
  listEl.setAttribute('role', 'list');

  const emptyEl = document.createElement('div');
  emptyEl.className = 'panel-empty';
  emptyEl.textContent = 'Belum ada artifact di percakapan ini.';

  listWrap.appendChild(listEl);

  // Preview pane
  const previewPane = document.createElement('div');
  previewPane.className = 'artifact-preview-pane';
  previewPane.hidden = true;

  const previewHeader = document.createElement('div');
  previewHeader.className = 'artifact-preview-header';

  const previewTitle = document.createElement('span');
  previewTitle.className = 'artifact-preview-title';

  const previewControls = document.createElement('div');
  previewControls.className = 'artifact-preview-controls';

  const versionSelect = document.createElement('select');
  versionSelect.className = 'artifact-version-select';
  versionSelect.setAttribute('aria-label', 'Pilih versi artifact');
  versionSelect.hidden = true;

  const openAppBtn = document.createElement('button');
  openAppBtn.type = 'button';
  openAppBtn.className = 'panel-btn-ghost';
  openAppBtn.title = 'Buka di aplikasi bawaan';
  openAppBtn.append(createIcon('external-link', { size: 13 }), Object.assign(document.createElement('span'), { textContent: 'Buka di aplikasi' }));

  const finderBtn = document.createElement('button');
  finderBtn.type = 'button';
  finderBtn.className = 'panel-btn-ghost';
  finderBtn.title = 'Tampilkan di Finder';
  finderBtn.textContent = 'Finder';

  previewControls.append(versionSelect, openAppBtn, finderBtn);
  previewHeader.append(previewTitle, previewControls);

  const previewBody = document.createElement('div');
  previewBody.className = 'artifact-preview-body';

  previewPane.append(previewHeader, previewBody);

  container.replaceChildren(previewBar, urlError, listWrap, emptyEl, previewPane);

  /** @type {import('./state.js').Conversation | null} */
  let activeConv = null;
  let scope = { cwd: '~', home: '' };
  /** @type {import('../core/artifacts.js').ArtifactItem[]} */
  let items = [];
  let selectedPath = '';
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
    previewPane.hidden = false;
    previewTitle.textContent = url;
    versionSelect.hidden = true;
    openAppBtn.hidden = true;
    finderBtn.hidden = true;

    previewSeq++;
    previewTitle.title = url;
    previewBody.replaceChildren(createArtifactFrame(`Pratinjau web lokal ${url}`, { url }));
    renderList();
  }

  function populateVersions(filePath) {
    const versions = getHistory(activeConv?.id, filePath);
    if (!versions.length) {
      versionSelect.hidden = true;
      versionSelect.replaceChildren();
      return;
    }
    versionSelect.hidden = false;
    const frag = document.createDocumentFragment();
    const latestOpt = document.createElement('option');
    latestOpt.value = 'latest';
    latestOpt.textContent = `v${versions.length} (Terbaru)`;
    frag.appendChild(latestOpt);

    for (let i = versions.length - 1; i >= 0; i -= 1) {
      const v = versions[i];
      const opt = document.createElement('option');
      opt.value = String(v.version);
      opt.textContent = `v${v.version}`;
      frag.appendChild(opt);
    }
    versionSelect.replaceChildren(frag);
    versionSelect.value = 'latest';
  }

  async function renderArtifactPreview(item, versionKey = 'latest') {
    const platform = opts.getPlatform();
    if (!platform || !item) return;

    activeLocalUrl = '';
    urlReloadBtn.hidden = true;
    previewPane.hidden = false;
    previewTitle.textContent = item.name;
    previewTitle.title = item.path;
    openAppBtn.hidden = false;
    finderBtn.hidden = false;

    const seq = ++previewSeq;
    const loading = document.createElement('div');
    loading.className = 'panel-loading-row';
    loading.append(createSpinner({ size: 13 }), Object.assign(document.createElement('span'), { textContent: 'Memuat pratinjau…' }));
    previewBody.replaceChildren(loading);

    try {
      const version = getHistory(activeConv?.id, item.path).find(v => String(v.version) === versionKey);
      const preview = await renderFilePreview(platform, item, version?.snapshotPath, scope, () => openSelected(false));
      if (seq === previewSeq) previewBody.replaceChildren(preview);
    } catch (err) {
      if (seq === previewSeq) showPreviewError(err);
    }
  }

  function showPreviewError(err) {
    const message = document.createElement('div');
    message.className = 'panel-empty is-error';
    message.textContent = err?.message || 'Gagal memuat pratinjau artifact.';
    previewBody.replaceChildren(message);
  }

  async function openSelected(reveal) {
    const platform = opts.getPlatform();
    if (!platform || !selectedPath) return;
    const seq = previewSeq;
    try {
      await openArtifact(platform, selectedPath, scope, reveal);
    } catch (err) {
      if (seq === previewSeq) showPreviewError(err);
    }
  }

  function renderList() {
    listWrap.hidden = items.length === 0;
    emptyEl.hidden = items.length > 0 || Boolean(activeLocalUrl);
    const frag = document.createDocumentFragment();
    for (const item of items) {
      const li = document.createElement('li');
      li.className = item.path === selectedPath ? 'artifact-row is-selected' : 'artifact-row';

      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'artifact-row-btn';
      btn.title = item.path;

      const iconName = item.kind === 'html' || item.kind === 'svg' ? 'code'
        : item.kind === 'markdown' ? 'file'
        : 'layers';
      btn.appendChild(createIcon(iconName, { size: 14, className: 'artifact-row-icon' }));

      const nameEl = document.createElement('span');
      nameEl.className = 'artifact-row-name';
      nameEl.textContent = item.name;

      const tagEl = document.createElement('span');
      tagEl.className = 'artifact-row-tag';
      tagEl.textContent = item.source === 'antigravity' ? 'Antigravity' : item.kind.toUpperCase();

      btn.append(nameEl, tagEl);
      btn.addEventListener('click', () => {
        selectedPath = item.path;
        populateVersions(item.path);
        renderList();
        void renderArtifactPreview(item, 'latest');
      });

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
      opts.onCountChange?.(0);
      renderList();
      if (!activeLocalUrl) previewPane.hidden = true;
      return;
    }

    try {
      const collected = await collectConversationArtifacts(platform, conv);
      if (seq !== refreshSeq || conv !== activeConv) return;
      scope = { cwd: collected.cwd, home: collected.home };
      items = collected.items;
      opts.onCountChange?.(items.length);
      renderList();

      if (selectedPath) {
        const current = items.find((i) => i.path === selectedPath);
        if (current) {
          populateVersions(current.path);
        } else {
          selectedPath = '';
          previewSeq++;
          previewBody.replaceChildren();
          if (!activeLocalUrl) previewPane.hidden = true;
        }
      }
    } catch {
      if (seq !== refreshSeq || conv !== activeConv) return;
      items = [];
      opts.onCountChange?.(0);
      renderList();
    }
  }

  async function onTurnDone(conv) {
    const platform = opts.getPlatform();
    if (!platform || !conv) return;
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

    if (conv.id === activeConv?.id) {
      await refresh(activeConv);
      if (conv.id !== activeConv?.id) return;
      const current = items.find(i => i.path === selectedPath);
      if (current) void renderArtifactPreview(current, versionSelect.value || 'latest');
    }
  }

  previewBar.addEventListener('submit', (event) => {
    event.preventDefault();
    const valid = validateLocalPreviewUrl(urlInput.value);
    if (!valid) {
      urlError.textContent = 'Hanya URL http://localhost:<port> atau http://127.0.0.1:<port> yang diizinkan.';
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
    if (current) void renderArtifactPreview(current, versionSelect.value);
  });

  openAppBtn.addEventListener('click', () => void openSelected(false));
  finderBtn.addEventListener('click', () => void openSelected(true));

  return {
    setConversation(conv, { refreshNow = true } = {}) {
      const switched = conv?.id !== activeConv?.id;
      activeConv = conv;
      if (switched) {
        previewSeq++;
        refreshSeq++;
        items = [];
        selectedPath = '';
        activeLocalUrl = '';
        urlReloadBtn.hidden = true;
        previewPane.hidden = true;
        previewBody.replaceChildren();
        renderList();
      }
      if (refreshNow) void refresh(conv);
    },
    onShow() {
      void refresh(activeConv);
    },
    onTurnDone,
    refresh,
  };
}
