// GitHub CLI (gh) repository picker panel for project folder management.

import {
  preferredRepoUrl,
  type GhAuthState,
  type GhCloneProtocol,
  type GitHubRepoItem,
  type GitHubRepoListResult,
} from '../core/github-repos.js';
import { deriveRepoDirName } from '../core/repo-clone.js';
import { createFormField, createFormHint } from './form-field.js';
import { createIcon } from './icons.js';
import { createUiButton, createUiElement, createUiInput } from './primitives.js';

export interface GitHubPickerDeps {
  ensureTools: (force?: boolean) => Promise<{ gitAvailable: boolean; gh: GhAuthState } | null>;
  listGitHubRepos: (opts?: { owner?: string; limit?: number }) => Promise<GitHubRepoListResult>;
  onSelectRepo: (picked: { url: string; dirName: string }) => void;
  onUseCloneUrl: () => void;
  onClose: () => void;
}

export function createProjectGitHubPicker(deps: GitHubPickerDeps) {
  const view = createUiElement('div', 'project-clone-view');
  view.hidden = true;

  const statusEl = createFormHint('');
  statusEl.setAttribute('role', 'status');
  const controls = createUiElement('div', 'project-clone-fields');
  const actions = document.createElement('div');
  actions.className = 'form-path-row';

  let generation = 0;
  let loading = false;
  let loadedRepos: GitHubRepoItem[] = [];
  let protocol: GhCloneProtocol = 'https';
  let ownerSuggestions: Array<{ value: string; label: string }> = [];

  const recheckBtn = createUiButton({
    label: 'Periksa lagi',
    variant: 'secondary',
    size: 'sm',
    type: 'button',
    onClick: () => void load(true),
  });
  const switchToUrlBtn = createUiButton({
    label: 'Gunakan Clone URL',
    variant: 'secondary',
    size: 'sm',
    type: 'button',
    onClick: () => deps.onUseCloneUrl(),
  });
  const closeBtn = createUiButton({
    label: 'Tutup',
    variant: 'secondary',
    size: 'sm',
    type: 'button',
    onClick: () => deps.onClose(),
  });
  actions.append(recheckBtn, switchToUrlBtn, closeBtn);

  const ownerInput = createUiInput({
    id: 'proj-gh-owner',
    placeholder: 'Akun saya (kosongkan) atau nama organisasi',
    clearable: true,
    getSuggestions: () => ownerSuggestions,
  });
  const loadOwnerBtn = createUiButton({
    label: 'Muat daftar',
    variant: 'secondary',
    size: 'md',
    type: 'button',
    onClick: () => void fetchRepos(),
  });
  const ownerRow = document.createElement('div');
  ownerRow.className = 'form-path-row';
  ownerRow.append(ownerInput.el, loadOwnerBtn);

  const searchInput = createUiInput({
    id: 'proj-gh-search',
    placeholder: 'Cari nama repository…',
    clearable: true,
  });
  const metaEl = createFormHint('');
  const listEl = createUiElement('div', 'project-repo-list');
  listEl.setAttribute('role', 'list');
  listEl.setAttribute('aria-label', 'Repository GitHub');

  controls.append(
    createFormField('proj-gh-owner', 'Pemilik / organisasi GitHub', ownerRow),
    createFormField('proj-gh-search', 'Cari repository', searchInput.el),
    metaEl,
    listEl,
  );
  view.append(createUiElement('strong', 'project-clone-title', 'Pilih dari GitHub'), statusEl, controls, actions);

  function renderRepos() {
    listEl.replaceChildren();
    const query = searchInput.value.trim().toLowerCase();
    const visible = query
      ? loadedRepos.filter(repo => repo.nameWithOwner.toLowerCase().includes(query))
      : loadedRepos;
    if (!visible.length) {
      listEl.append(createFormHint(loadedRepos.length ? 'Tidak ada repository yang cocok dengan pencarian.' : 'Belum ada repository yang ditampilkan.'));
      return;
    }
    for (const repo of visible) {
      const row = createUiElement('div', 'project-repo-row');
      row.setAttribute('role', 'listitem');
      const chosenUrl = preferredRepoUrl(repo, protocol);
      const pickBtn = createUiButton({
        label: 'Pilih',
        ariaLabel: `Pilih ${repo.nameWithOwner}`,
        variant: 'secondary',
        size: 'sm',
        type: 'button',
        onClick: () => deps.onSelectRepo({ url: chosenUrl, dirName: deriveRepoDirName(chosenUrl) }),
      });
      const title = createUiElement('div', 'project-item-title');
      const name = createUiElement('span', 'project-item-name', repo.nameWithOwner);
      name.title = repo.nameWithOwner;
      title.append(name, createUiElement('span', 'ui-option-badge', repo.isPrivate ? 'Privat' : 'Publik'));
      const url = createUiElement('span', 'project-item-path', chosenUrl);
      url.title = chosenUrl;
      const meta = createUiElement('div', 'project-item-meta');
      meta.append(title, url);
      row.append(createIcon(repo.isPrivate ? 'lock' : 'globe', { size: 15, className: 'project-item-icon' }), meta, pickBtn);
      listEl.append(row);
    }
  }

  async function fetchRepos() {
    if (loading) return;
    const current = generation;
    loading = true;
    loadOwnerBtn.disabled = true;
    statusEl.textContent = 'Memuat daftar repository dari GitHub…';
    try {
      const result = await deps.listGitHubRepos({ owner: ownerInput.value.trim() });
      if (current !== generation) return;
      loadedRepos = result.repos;
      statusEl.textContent = `Metode clone sesuai konfigurasi gh: ${protocol.toUpperCase()}.`;
      metaEl.textContent = result.truncated
        ? `Menampilkan ${loadedRepos.length} dari batas ${result.limit} repository. Masukkan pemilik/organisasi atau gunakan Clone URL untuk repository lainnya.`
        : `Menampilkan ${loadedRepos.length} repository (batas ${result.limit}). Daftar satu akun tidak mencakup semua repository; masukkan pemilik/organisasi atau gunakan Clone URL bila perlu.`;
      renderRepos();
    } catch (error) {
      if (current !== generation) return;
      loadedRepos = [];
      listEl.replaceChildren();
      statusEl.textContent = error instanceof Error ? error.message : 'Gagal memuat daftar repository dari GitHub.';
    } finally {
      if (current === generation) {
        loading = false;
        loadOwnerBtn.disabled = false;
      }
    }
  }

  async function load(force = false) {
    const current = generation;
    controls.hidden = true;
    statusEl.textContent = 'Memeriksa status GitHub CLI (gh)…';
    const checked = await deps.ensureTools(force);
    if (current !== generation || !checked) return;

    switchToUrlBtn.hidden = !checked.gitAvailable;
    if (checked.gh.state !== 'ready') {
      const extra = checked.gitAvailable
        ? ' Clone URL tetap tersedia dengan Git.'
        : ' Git juga belum ditemukan; folder lokal biasa tetap bisa dipakai.';
      statusEl.textContent = `${checked.gh.message}${extra}`;
      return;
    }

    protocol = checked.gh.protocol;
    ownerSuggestions = checked.gh.owners.map(owner => ({ value: owner, label: owner }));
    controls.hidden = false;
    await fetchRepos();
  }

  searchInput.input.addEventListener('input', renderRepos);

  return {
    el: view,
    get busy() { return loading; },
    show() {
      generation++;
      view.hidden = false;
      void load();
    },
    hide() {
      generation++;
      loading = false;
      view.hidden = true;
    },
    reset() {
      generation++;
      loading = false;
      view.hidden = true;
      loadedRepos = [];
      ownerInput.value = '';
      searchInput.value = '';
      listEl.replaceChildren();
      statusEl.textContent = '';
      metaEl.textContent = '';
    },
  };
}
