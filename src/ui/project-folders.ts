import { isInsidePath } from '../core/scoped-files.js';
import type { createProjectService } from '../core/projects.js';
import { createFormHint } from './form-field.js';
import { createIcon } from './icons.js';
import { createUiButton, createUiElement } from './primitives.js';
import { createProjectRepoClone, type ProjectRepoCloneHandlers } from './project-repo-clone.js';
import { createSettingsSection } from './settings-section.js';

type ProjectService = ReturnType<typeof createProjectService>;
type FolderAction = 'primary' | 'detach' | 'reconnect';
export interface ProjectFolderHandlers extends Partial<ProjectRepoCloneHandlers> {
  list: ProjectService['listFolders'];
  inspect: ProjectService['inspectFolder'];
  openWorkspace: ProjectService['openWorkspace'];
  add: (id: string, path: string) => Promise<string>;
  change: (id: string, folderId: string, action: FolderAction, path?: string) => Promise<string>;
}

export function createProjectFolders(
  handlers: ProjectFolderHandlers,
  browse: (initial: string, onPick: (path: string) => void) => void,
  onPrimary: (path: string) => void,
) {
  const { section, card } = createSettingsSection('Folder & Repository');
  const list = document.createElement('div');
  list.className = 'project-folder-list';
  const decision = document.createElement('div');
  decision.className = 'project-folder-decision';
  const note = createUiElement('p', 'form-error');
  note.setAttribute('role', 'status');
  const workspace = createFormHint('');
  section.hidden = true;
  let id = '';
  let generation = 0;
  let busy = false;
  let creating = false;
  let locationPrompt: HTMLElement | null = null;
  let drafts: Awaited<ReturnType<ProjectFolderHandlers['list']>> = [];

  function draftPrimary() { return drafts.find(folder => folder.primary)?.path ?? ''; }

  async function addDraft(path: string, folderId?: string) {
    const current = generation;
    const info = await handlers.inspect(path);
    if (current !== generation) return draftPrimary();
    if (drafts.some(folder => folder.id !== folderId && folder.canonicalPath === info.canonicalPath)) {
      throw new Error('Folder ini sudah terdaftar, termasuk melalui tautan simbolik.');
    }
    const existing = drafts.find(folder => folder.id === folderId);
    const next = {
      id: existing?.id ?? crypto.randomUUID(), projectId: '', path, canonicalPath: info.canonicalPath,
      name: existing?.name ?? (info.canonicalPath.split('/').at(-1) || path),
      primary: existing?.primary ?? !drafts.length, position: existing?.position ?? drafts.length,
      info, overlaps: false,
    };
    drafts = existing ? drafts.map(folder => folder.id === existing.id ? next : folder) : [...drafts, next];
    return draftPrimary();
  }

  function change(projectId: string, folderId: string, action: FolderAction, path?: string) {
    if (!creating) return handlers.change(projectId, folderId, action, path);
    if (action === 'reconnect' && path) return addDraft(path, folderId);
    if (action === 'detach') drafts = drafts.filter(folder => folder.id !== folderId);
    const primary = action === 'primary' ? folderId : (drafts.find(folder => folder.primary) ?? drafts[0])?.id;
    drafts = drafts.map(folder => ({ ...folder, primary: folder.id === primary }));
    return Promise.resolve(draftPrimary());
  }

  function button(label: string, onClick: () => void) {
    return createUiButton({ label, variant: 'secondary', size: 'sm', type: 'button', onClick });
  }

  async function run(action: (projectId: string) => Promise<unknown>) {
    if (busy || section.hidden) return;
    const current = generation;
    busy = true;
    decision.replaceChildren();
    note.textContent = '';
    try {
      await action(id);
    } catch (error) {
      if (current === generation) note.textContent = error instanceof Error ? error.message : 'Operasi folder gagal. Coba lagi.';
    } finally {
      busy = false;
    }
  }

  async function refresh(projectId: string) {
    const current = generation;
    const folders = creating ? drafts.map(folder => ({
      ...folder, overlaps: drafts.some(other => other.id !== folder.id
        && (isInsidePath(folder.canonicalPath, other.canonicalPath) || isInsidePath(other.canonicalPath, folder.canonicalPath))),
    })) : await handlers.list(projectId);
    if (current !== generation) return;
    list.replaceChildren();
    for (const folder of folders) {
      const row = document.createElement('div');
      row.className = 'project-folder-row';
      const rowActions = document.createElement('div');
      rowActions.className = 'form-path-row';
      const title = createUiElement('div', 'project-item-title');
      title.append(createUiElement('span', 'project-item-name', folder.name));
      if (folder.primary) title.append(createUiElement('span', 'ui-option-badge', 'Utama'));
      if (folder.info) {
        title.append(createUiElement('span', 'ui-option-badge', folder.info.root
          ? `Git · ${folder.info.branch || 'HEAD terlepas'}` : 'Folder biasa'));
      }
      const path = createUiElement('span', 'project-item-path', folder.path);
      path.title = folder.path;
      const meta = createUiElement('div', 'project-item-meta');
      meta.append(title, path);
      if (!folder.info) meta.append(createUiElement('p', 'project-item-warning is-danger', 'Folder tidak ditemukan atau lokasi berubah'));
      if (folder.overlaps) meta.append(createUiElement('p', 'project-item-warning', 'Cakupan bertumpuk dengan folder lain di proyek ini.'));
      if (!folder.primary && folder.info) rowActions.append(button('Jadikan utama', () => void mutate(pid => change(pid, folder.id, 'primary'))));
      rowActions.append(
        button('Hubungkan ulang', () => pick(folder.path, (pid, path) => change(pid, folder.id, 'reconnect', path))),
        button('Lepaskan', () => {
          if (busy) return;
          if (creating) {
            void mutate(pid => change(pid, folder.id, 'detach'));
            return;
          }
          decision.replaceChildren(
            createFormHint(folders.length === 1
              ? 'Chat baru akan memakai folder kerja bawaan. Chat terkait harus memilih ulang folder kerja. Berkas di disk tetap tersimpan.'
              : 'Chat terkait harus memilih ulang folder kerja. Berkas di disk tetap tersimpan.'),
            button('Konfirmasi lepaskan', () => void mutate(pid => change(pid, folder.id, 'detach'))),
            button('Batal', () => decision.replaceChildren()),
          );
        }),
      );
      meta.append(rowActions);
      row.append(createIcon('folder', { size: 15, className: 'project-item-icon' }), meta);
      list.append(row);
    }
  }

  function mutate(action: (projectId: string) => Promise<string>) {
    const current = generation;
    return run(async projectId => {
      const primary = await action(projectId);
      if (current !== generation) return;
      onPrimary(primary);
      await refresh(projectId);
    });
  }

  function pick(initial: string, action: (projectId: string, path: string) => Promise<string>) {
    if (busy) return;
    const current = generation;
    browse(initial, picked => {
      if (current !== generation) return;
      void run(async () => {
        const info = await handlers.inspect(picked);
        if (current !== generation) return;
        if (info.root && info.root !== info.canonicalPath) {
          const root = info.root;
          locationPrompt = createFormHint(`Root repository: ${root}. Pilih lokasi yang ingin didaftarkan.`);
          decision.append(
            locationPrompt,
            button('Gunakan root repository', () => void mutate(pid => action(pid, root))),
            button('Gunakan folder pilihan', () => void mutate(pid => action(pid, picked))),
            button('Batal', () => decision.replaceChildren()),
          );
          return;
        }
        const primary = await action(id, picked);
        if (current !== generation) return;
        onPrimary(primary);
        await refresh(id);
      });
    });
  }

  const clonePanel = handlers.checkCloneTools && handlers.listGitHubRepos && handlers.cloneRepo
    ? createProjectRepoClone(
      {
        checkCloneTools: handlers.checkCloneTools,
        listGitHubRepos: handlers.listGitHubRepos,
        cloneRepo: handlers.cloneRepo,
      },
      browse,
      async clonedPath => {
        const primary = creating ? await addDraft(clonedPath) : await handlers.add(id, clonedPath);
        onPrimary(primary);
        await refresh(id);
      },
    )
    : null;

  const actions = document.createElement('div');
  actions.className = 'form-path-row';
  actions.append(
    button('Tambah folder lokal', () => pick('', (pid, path) => creating ? addDraft(path) : handlers.add(pid, path))),
    ...(clonePanel ? [
      button('Clone URL', () => void clonePanel.openUrl()),
      button('Pilih dari GitHub', () => void clonePanel.openGitHub()),
    ] : []),
  );

  const openWorkspace = button('Buka folder kerja bawaan', () => void run(handlers.openWorkspace));
  const body = document.createElement('div');
  body.className = 'project-folders';
  body.append(list, decision, note, actions, ...(clonePanel ? [clonePanel.el] : []), workspace, openWorkspace);
  card.append(body);

  return {
    section,
    get busy() { return busy || Boolean(clonePanel?.busy); },
    /** A picked folder is not registered until the user chooses between it and its repository root. */
    get awaitingLocation() { return locationPrompt?.parentElement === decision; },
    additionalPaths: () => drafts.filter(folder => !folder.primary).map(folder => folder.path),
    show(project: { id: string; internalPath?: string | null } | null, available: boolean) {
      generation++;
      id = project?.id || '';
      creating = !project;
      drafts = [];
      clonePanel?.reset();
      section.hidden = !available;
      openWorkspace.hidden = creating;
      list.replaceChildren();
      decision.replaceChildren();
      note.textContent = '';
      workspace.textContent = project?.internalPath
        ? `Folder kerja bawaan · ${project.internalPath}/workspace`
        : 'Folder kerja bawaan akan disiapkan jika proyek dibuat tanpa folder lokal.';
      if (id && available) {
        const current = generation;
        void refresh(id).catch(error => {
          if (current === generation) note.textContent = error instanceof Error ? error.message : 'Gagal membaca folder proyek.';
        });
      }
    },
  };
}
