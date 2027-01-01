// Choose where a chat belongs and confirm what the next message will use. Menu and drag share this dialog.
import { PERMISSIONS } from './agents.js';
import { manageDialog } from './dialog-lifecycle.js';
import type { MoveChatOptions, MovePlan } from './move-chat.js';
import { createUiButton, createUiElement, createUiInput } from './primitives.js';
import type { Conversation, Project } from './state.js';

export interface MoveChatDialogHandlers {
  getConversation: (id: string) => Conversation | undefined;
  getProjects: () => Project[];
  preview: (id: string, projectId: string | null, options: MoveChatOptions) => Promise<{ plan: MovePlan; blocked: string }>;
  /** Save the move. A rejection keeps the dialog open with its message. */
  move: (id: string, projectId: string | null, options: MoveChatOptions) => Promise<void> | undefined;
  pickFolder: (initialPath: string, onSelect: (path: string) => void) => void;
  onMoved?: (conv: Conversation, destination: string) => void;
}

const NO_PROJECT = 'Tanpa proyek';
const CONTEXT_NOTE = 'Pesan berikutnya memakai instruksi, memori proyek, skill, MCP, dan izin dari tujuan, dengan sesi agen baru. '
  + 'Riwayat ikut bersama chat. File, commit, branch, dan PR tidak dipindahkan.';

export function createMoveChatDialog(host: HTMLElement, handlers: MoveChatDialogHandlers) {
  let conv: Conversation | null = null;
  /** `undefined` until a destination is chosen; `null` means no project. */
  let target: string | null | undefined;
  let folderIds: string[] | undefined;
  let folderPath: string | undefined;
  let query = '';
  let ready = false;
  let previewSeq = 0;

  const dialog = createUiElement('dialog', 'stasiun-dialog panel-confirm-dialog move-chat-dialog');
  const title = createUiElement('h2', 'dialog-title', 'Pindahkan chat');
  const subtitle = createUiElement('p', 'dialog-body');
  const searchHost = createUiElement('div');
  const list = createUiElement('div', 'folder-scope-list');
  list.setAttribute('role', 'group');
  list.setAttribute('aria-label', 'Tujuan chat');
  const details = createUiElement('div', 'move-chat-details');
  const error = createUiElement('p', 'panel-status-msg is-error');
  error.setAttribute('role', 'alert');
  error.hidden = true;
  const footer = createUiElement('div', 'dialog-footer');
  const cancelBtn = createUiButton({ label: 'Batal', variant: 'secondary', className: 'btn-secondary' });
  const moveBtn = createUiButton({ label: 'Pindahkan', variant: 'primary', className: 'btn-primary' });
  footer.append(cancelBtn, moveBtn);
  dialog.append(title, subtitle, searchHost, list, details, error, footer);
  host.appendChild(dialog);

  const ctrl = manageDialog(dialog, title, moveBtn, 'move-chat-title');
  cancelBtn.addEventListener('click', () => ctrl.close());
  moveBtn.addEventListener('click', () => void submit());

  const activeProjects = () => handlers.getProjects().filter(project => !project.archived);
  const currentId = () => conv?.projectId ?? null;
  const nameOf = (id: string | null) => id === null ? NO_PROJECT
    : handlers.getProjects().find(project => project.id === id)?.name ?? 'Proyek tidak ditemukan';
  const options = (): MoveChatOptions => ({ folderIds, folderPath });

  function showError(message: string) {
    error.textContent = message;
    error.hidden = !message;
  }

  function setReady(value: boolean) {
    ready = value;
    moveBtn.setAttribute('aria-disabled', String(!value));
  }

  function choose(id: string | null) {
    if (moveBtn.disabled) return;
    target = id;
    folderIds = undefined;
    folderPath = undefined;
    renderList();
    void renderDetails();
  }

  function renderList() {
    const needle = query.trim().toLowerCase();
    const rows: Array<{ id: string | null; name: string; path: string }> = [
      { id: null, name: NO_PROJECT, path: 'Folder chat mandiri atau folder pilihanmu' },
      ...activeProjects().map(project => ({ id: project.id, name: project.name, path: project.path || 'Workspace bawaan proyek' })),
    ];
    const visible = rows.filter(row => !needle || `${row.name} ${row.path}`.toLowerCase().includes(needle));
    list.replaceChildren(...visible.map(row => {
      const button = createUiElement('button', 'folder-scope-item move-chat-target');
      const current = row.id === currentId();
      button.setAttribute('aria-pressed', String(row.id === target));
      if (current) button.setAttribute('aria-disabled', 'true');
      const meta = createUiElement('span', 'folder-scope-meta');
      const nameRow = createUiElement('span', 'folder-scope-name-row');
      nameRow.append(createUiElement('span', 'folder-scope-name', row.name));
      if (current) nameRow.append(createUiElement('span', 'folder-scope-badge', 'Saat ini'));
      meta.append(nameRow, createUiElement('span', 'folder-scope-path', row.path));
      button.append(meta);
      button.addEventListener('click', () => { if (!current) choose(row.id); });
      return button;
    }));
    if (!visible.length) list.append(createUiElement('p', 'folder-scope-empty', 'Tidak ada proyek yang cocok.'));
  }

  function folderChoices(project: Project, plan: MovePlan): HTMLElement | null {
    const folders = project.folders ?? [];
    if (folders.length < 2) return null;
    const selected = new Set(plan.folderIds ?? []);
    const group = createUiElement('div', 'folder-scope-list');
    group.setAttribute('role', 'group');
    group.setAttribute('aria-label', 'Folder yang dipakai');
    for (const folder of folders) {
      const row = createUiElement('label', 'folder-scope-item');
      const box = createUiElement('input', 'folder-scope-checkbox');
      box.type = 'checkbox';
      box.checked = selected.has(folder.id);
      box.addEventListener('change', () => {
        if (box.checked) selected.add(folder.id);
        else if (selected.size > 1) selected.delete(folder.id);
        else {
          box.checked = true;
          showError('Pilih minimal satu folder tujuan.');
          return;
        }
        folderIds = folders.filter(item => selected.has(item.id)).map(item => item.id);
        void renderDetails();
      });
      const meta = createUiElement('span', 'folder-scope-meta');
      meta.append(createUiElement('span', 'folder-scope-name', folder.path.split('/').pop() || folder.path),
        createUiElement('span', 'folder-scope-path', folder.path));
      row.append(box, meta);
      group.append(row);
    }
    return group;
  }

  async function renderDetails() {
    const seq = ++previewSeq;
    const moving = conv;
    setReady(false);
    showError('');
    if (!moving || target === undefined) {
      details.replaceChildren(createUiElement('p', 'folder-scope-notice', 'Pilih tujuan untuk melihat folder dan izin yang akan dipakai.'));
      return;
    }
    const destination = target;
    try {
      const { plan, blocked } = await handlers.preview(moving.id, destination, options());
      if (seq !== previewSeq) return;
      const before = [moving.cwd, ...(moving.additionalDirs ?? [])].join(', ');
      const after = [plan.cwd, ...plan.additionalDirs].join(', ');
      const permission = PERMISSIONS.find(item => item.id === plan.permission)?.label ?? plan.permission;
      const nodes: HTMLElement[] = [
        createUiElement('p', 'move-chat-line', `Dari ${nameOf(currentId())}: ${before}`),
        createUiElement('p', 'move-chat-line', `Ke ${nameOf(destination)}: ${after}`),
        createUiElement('p', 'move-chat-line',
          `Izin: ${permission} (${moving.permissionOverride ? 'pilihan chat ini' : destination === null ? 'pengaturan global' : 'pengaturan tujuan'})`),
      ];
      const project = activeProjects().find(item => item.id === destination);
      const choices = project ? folderChoices(project, plan) : null;
      if (choices) nodes.push(choices);
      if (destination === null) {
        nodes.push(createUiButton({
          label: 'Pilih folder lain', variant: 'secondary', size: 'sm', icon: 'folder',
          onClick: () => handlers.pickFolder(plan.cwd, path => {
            if (conv !== moving || target !== null) return;
            folderPath = path;
            void renderDetails();
          }),
        }));
      }
      nodes.push(createUiElement('p', 'folder-scope-notice', CONTEXT_NOTE));
      details.replaceChildren(...nodes);
      showError(blocked);
      setReady(!blocked);
    } catch (failure) {
      if (seq !== previewSeq) return;
      details.replaceChildren();
      showError((failure as Error)?.message || 'Tujuan belum bisa diperiksa. Coba lagi.');
    }
  }

  async function submit() {
    if (!conv || target === undefined || !ready || moveBtn.disabled) return;
    const moving = conv;
    const destination = target;
    moveBtn.disabled = true;
    cancelBtn.disabled = true;
    showError('');
    let moved = false;
    try {
      await handlers.move(moving.id, destination, options());
      moved = true;
    } catch (failure) {
      showError((failure as Error)?.message || 'Chat belum berhasil dipindahkan. Coba lagi.');
    } finally {
      moveBtn.disabled = false;
      cancelBtn.disabled = false;
    }
    if (!moved) return;
    ctrl.close();
    handlers.onMoved?.(moving, nameOf(destination));
  }

  return {
    /** `projectId` preselects a destination, for example after a drag. */
    open(id: string, projectId?: string | null) {
      if (moveBtn.disabled) return;
      const found = handlers.getConversation(id);
      if (!found) return;
      conv = found;
      target = projectId === currentId() ? undefined : projectId;
      folderIds = undefined;
      folderPath = undefined;
      query = '';
      subtitle.textContent = `Pilih tujuan untuk "${found.title || 'Percakapan baru'}".`;
      const search = createUiInput({
        type: 'search', placeholder: 'Cari proyek', ariaLabel: 'Cari proyek',
        onInput: value => { query = value; renderList(); },
      });
      searchHost.replaceChildren(search.el);
      renderList();
      void renderDetails();
      ctrl.open(target === undefined ? search.input : cancelBtn);
    },
  };
}
