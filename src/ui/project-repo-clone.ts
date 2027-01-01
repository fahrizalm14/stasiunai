// Inline panel for cloning a Git repository by URL or selecting one via local GitHub CLI (gh).

import type { GhAuthState, GitHubRepoListResult } from '../core/github-repos.js';
import {
  deriveRepoDirName,
  previewCloneTarget,
  type CloneRequest,
  type ClonedRepository,
} from '../core/repo-clone.js';
import { createUiButton, createUiInput } from './primitives.js';
import { createProjectGitHubPicker } from './project-github-picker.js';

export interface ProjectRepoCloneHandlers {
  checkCloneTools: () => Promise<{ gitAvailable: boolean; gh: GhAuthState }>;
  listGitHubRepos: (opts?: { owner?: string; limit?: number }) => Promise<GitHubRepoListResult>;
  cloneRepo: (request: CloneRequest) => Promise<ClonedRepository>;
}

function hint(text = '') {
  const el = document.createElement('p');
  el.className = 'form-hint';
  el.textContent = text;
  return el;
}

function field(id: string, labelText: string, control: HTMLElement) {
  const wrap = document.createElement('div');
  wrap.className = 'form-field';
  const label = document.createElement('label');
  label.className = 'form-label';
  label.htmlFor = id;
  label.textContent = labelText;
  wrap.append(label, control);
  return wrap;
}

export function createProjectRepoClone(
  handlers: ProjectRepoCloneHandlers,
  browse: (initial: string, onPick: (path: string) => void) => void,
  onCloned: (path: string) => Promise<void>,
) {
  const root = document.createElement('div');
  root.className = 'project-repo-clone';
  root.hidden = true;

  let mode: 'closed' | 'url' | 'github' = 'closed';
  let generation = 0;
  let cloning = false;
  let checking = false;
  let customDirName = false;
  let controller: AbortController | null = null;
  let tools: { gitAvailable: boolean; gh: GhAuthState } | null = null;

  const urlView = document.createElement('div');
  const gitWarning = hint('');
  gitWarning.hidden = true;

  const urlInput = createUiInput({
    id: 'proj-clone-url',
    placeholder: 'https://github.com/pemilik/repo.git atau git@github.com:pemilik/repo.git',
    mono: true,
    spellcheck: false,
    clearable: true,
  });

  const parentInput = createUiInput({
    id: 'proj-clone-parent',
    placeholder: '/Users/nama/Developer',
    mono: true,
    icon: 'folder',
    spellcheck: false,
  });

  const browseParentBtn = createUiButton({
    label: 'Telusuri…',
    variant: 'secondary',
    size: 'sm',
    type: 'button',
    onClick: () => {
      if (cloning) return;
      browse(parentInput.value.trim(), picked => {
        parentInput.value = picked;
        updatePreview();
      });
    },
  });

  const parentRow = document.createElement('div');
  parentRow.className = 'form-path-row';
  parentRow.append(parentInput.el, browseParentBtn);

  const dirInput = createUiInput({
    id: 'proj-clone-dir',
    placeholder: 'nama-folder',
    mono: true,
    spellcheck: false,
  });

  const previewEl = hint('');
  const cloneStatus = hint('');
  cloneStatus.setAttribute('role', 'status');
  const cloneError = document.createElement('p');
  cloneError.className = 'form-error';
  cloneError.setAttribute('role', 'alert');
  cloneError.hidden = true;

  const retryCloneBtn = createUiButton({
    label: 'Coba lagi',
    variant: 'secondary',
    size: 'sm',
    type: 'button',
    onClick: () => void startClone(),
  });
  retryCloneBtn.hidden = true;

  const startCloneBtn = createUiButton({
    label: 'Mulai clone',
    variant: 'primary',
    size: 'sm',
    type: 'button',
    onClick: () => void startClone(),
  });

  const cancelCloneBtn = createUiButton({
    label: 'Batal',
    variant: 'secondary',
    size: 'sm',
    type: 'button',
    onClick: () => {
      if (cloning && controller) {
        controller.abort();
        return;
      }
      close();
    },
  });

  const urlActions = document.createElement('div');
  urlActions.className = 'form-path-row';
  urlActions.append(startCloneBtn, retryCloneBtn, cancelCloneBtn);

  urlView.append(
    gitWarning,
    field('proj-clone-url', 'URL repository (HTTPS atau SSH)', urlInput.el),
    field('proj-clone-parent', 'Folder tujuan', parentRow),
    field('proj-clone-dir', 'Nama direktori', dirInput.el),
    previewEl,
    cloneStatus,
    cloneError,
    urlActions,
  );

  async function ensureTools(force = false) {
    if (!force && tools) return tools;
    const current = generation;
    checking = true;
    try {
      const checked = await handlers.checkCloneTools();
      if (current !== generation) return null;
      tools = checked;
      return checked;
    } finally {
      if (current === generation) checking = false;
    }
  }

  const githubPicker = createProjectGitHubPicker({
    ensureTools,
    listGitHubRepos: handlers.listGitHubRepos,
    onSelectRepo: picked => void openUrl(picked),
    onUseCloneUrl: () => void openUrl(),
    onClose: () => close(),
  });

  root.append(urlView, githubPicker.el);

  function updatePreview() {
    const parent = parentInput.value.trim();
    const dir = dirInput.value.trim();
    const target = previewCloneTarget(parent, dir);
    if (target) {
      previewEl.textContent = `Lokasi akhir: ${target}`;
    } else if (!parent && !dir) {
      previewEl.textContent = 'Pilih folder tujuan dan nama direktori untuk melihat lokasi akhir.';
    } else {
      previewEl.textContent = 'Lokasi akhir belum valid. Pastikan folder tujuan absolut dan nama direktori valid.';
    }
  }

  function setCloneBusy(active: boolean) {
    cloning = active;
    urlInput.input.disabled = active;
    parentInput.input.disabled = active;
    dirInput.input.disabled = active;
    browseParentBtn.disabled = active;
    startCloneBtn.disabled = active || (tools !== null && !tools.gitAvailable);
    cancelCloneBtn.textContent = active ? 'Batalkan clone' : 'Batal';
  }

  function syncGitNotice() {
    if (tools && !tools.gitAvailable) {
      gitWarning.textContent = 'Git tidak ditemukan di komputer ini. Folder lokal biasa tetap bisa ditambahkan.';
      gitWarning.hidden = false;
      startCloneBtn.disabled = true;
    } else {
      gitWarning.textContent = '';
      gitWarning.hidden = true;
      startCloneBtn.disabled = cloning;
    }
  }

  async function startClone() {
    if (cloning) return;
    const current = generation;
    cloneError.hidden = true;
    cloneError.textContent = '';
    retryCloneBtn.hidden = true;
    const checked = await ensureTools();
    if (current !== generation || !checked) return;
    syncGitNotice();
    if (!checked.gitAvailable) return;

    controller = new AbortController();
    setCloneBusy(true);
    cloneStatus.textContent = 'Sedang meng-clone repository…';
    try {
      const result = await handlers.cloneRepo({
        url: urlInput.value.trim(),
        parentDir: parentInput.value.trim(),
        dirName: dirInput.value.trim(),
        signal: controller.signal,
      });
      if (current !== generation) return;
      cloneStatus.textContent = 'Clone selesai. Mendaftarkan folder…';
      await onCloned(result.path);
      if (current !== generation) return;
      close();
    } catch (error) {
      if (current !== generation) return;
      cloneStatus.textContent = '';
      cloneError.textContent = error instanceof Error ? error.message : 'Clone repository gagal.';
      cloneError.hidden = false;
      retryCloneBtn.hidden = false;
    } finally {
      if (current === generation) {
        controller = null;
        setCloneBusy(false);
      }
    }
  }

  async function openUrl(initial?: { url?: string; dirName?: string }) {
    if (cloning) return;
    mode = 'url';
    root.hidden = false;
    urlView.hidden = false;
    githubPicker.hide();
    cloneError.hidden = true;
    cloneError.textContent = '';
    cloneStatus.textContent = '';
    retryCloneBtn.hidden = true;
    if (initial?.url !== undefined) {
      urlInput.value = initial.url;
      customDirName = false;
    }
    if (initial?.dirName !== undefined) {
      dirInput.value = initial.dirName;
      customDirName = false;
    } else if (initial?.url) {
      dirInput.value = deriveRepoDirName(initial.url);
      customDirName = false;
    }
    updatePreview();
    await ensureTools();
    if (mode !== 'url') return;
    syncGitNotice();
  }

  function openGitHub() {
    if (cloning) return;
    mode = 'github';
    root.hidden = false;
    urlView.hidden = true;
    githubPicker.show();
  }

  function close() {
    if (controller) {
      controller.abort();
      controller = null;
    }
    generation++;
    mode = 'closed';
    cloning = false;
    checking = false;
    root.hidden = true;
    urlView.hidden = true;
    githubPicker.hide();
    cloneError.hidden = true;
    cloneStatus.textContent = '';
    retryCloneBtn.hidden = true;
    setCloneBusy(false);
  }

  urlInput.input.addEventListener('input', () => {
    if (!customDirName) dirInput.value = deriveRepoDirName(urlInput.value);
    updatePreview();
  });
  parentInput.input.addEventListener('input', updatePreview);
  dirInput.input.addEventListener('input', () => {
    customDirName = Boolean(dirInput.value.trim());
    updatePreview();
  });

  return {
    el: root,
    get busy() { return cloning || checking || githubPicker.busy; },
    openUrl,
    openGitHub,
    reset() {
      close();
      githubPicker.reset();
      tools = null;
      urlInput.value = '';
      parentInput.value = '';
      dirInput.value = '';
      customDirName = false;
    },
  };
}
