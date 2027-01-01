import { createProjectFolders, type ProjectFolderHandlers } from './project-folders.js';
import { createSettingsSection } from './settings-section.js';
// Project creation and editing <dialog> component using custom UI primitives.

import { androidSetting, saveAndroidSetting } from './android-settings.js';
import { AGENTS, EFFORTS, PERMISSIONS } from './agents.js';
import { normalizePermission } from './state.js';
import { manageDialog } from './dialog-lifecycle.js';
import { setButtonBusy } from './spinner.js';
import { createUiButton, createUiInput, createUiSelect, createUiSwitch } from './primitives.js';
import type { ModelInfo } from './agents.js';
import type { Project } from './state.js';

export interface ProjectPayload {
  name: string;
  path: string;
  additionalFolders?: string[];
  defaultAgent: string | null;
  defaultModel: string | null;
  defaultEffort: string | null;
  permission: string | null;
  remote: boolean;
  worktreePolicy: 'auto' | 'ask';
  worktreeCarryChanges: boolean;
  setupCommand: string | null;
}

export interface ProjectDialogHandlers {
  getModelsByAgent: () => Record<string, ModelInfo[]>;
  onBrowseFolder?: (currentPath: string, onPicked: (path: string) => void) => void;
  onCreate: (input: ProjectPayload) => Promise<string | void>;
  onUpdate: (id: string, patch: ProjectPayload) => Promise<void>;
  folders?: ProjectFolderHandlers;
  onDelete?: (id: string) => Promise<void>;
}

/**
 * Create a labeled form field container.
 */
function makeField(id: string, labelText: string, controlEl: HTMLElement, hintText?: string) {
  const field = document.createElement('div');
  field.className = 'form-field';
  const label = document.createElement('label');
  label.className = 'form-label';
  label.htmlFor = id;
  label.textContent = labelText;
  field.append(label, controlEl);
  if (hintText) {
    const hint = document.createElement('p');
    hint.className = 'form-hint';
    hint.id = `${id}-hint`;
    hint.textContent = hintText;
    field.append(hint);
  }
  return field;
}

/**
 * Create a switch row with title, optional description, and custom toggle switch.
 */
function makeSwitchRow({ id, title, desc, isCheckboxCompat = false }: {
  id: string;
  title: string;
  desc?: string;
  isCheckboxCompat?: boolean;
}) {
  const row = document.createElement('div');
  row.className = 'project-switch-row';

  const meta = document.createElement('div');
  meta.className = 'settings-row-meta';
  const label = document.createElement('label');
  label.className = 'form-label';
  label.htmlFor = id;
  label.textContent = title;
  meta.append(label);
  if (desc) {
    const descEl = document.createElement('span');
    descEl.className = 'settings-row-desc';
    descEl.textContent = desc;
    meta.append(descEl);
  }

  const toggle = createUiSwitch({ id, ariaLabel: title });
  if (isCheckboxCompat) toggle.el.classList.add('form-checkbox');
  row.append(meta, toggle.el);

  row.addEventListener('click', (event) => {
    const target = event.target instanceof Node ? event.target : null;
    if (!target || toggle.el.contains(target) || label.contains(target)) return;
    if (!toggle.disabled) toggle.el.click();
  });

  return { row, toggle };
}

/**
 * Create an accessible in-page dialog for creating or editing a project.
 */
export function createProjectDialog(mountPoint: HTMLElement, handlers: ProjectDialogHandlers) {
  let afterCreate: ((id: string) => Promise<void>) | undefined;
  const dialog = document.createElement('dialog');
  dialog.className = 'stasiun-dialog stasiun-form-dialog project-dialog';

  const shell = document.createElement('div');
  shell.className = 'project-dialog-shell';

  const header = document.createElement('div');
  header.className = 'project-dialog-header';

  const headingWrap = document.createElement('div');
  headingWrap.className = 'project-dialog-heading';

  const titleEl = document.createElement('h2');
  titleEl.className = 'dialog-title';
  titleEl.textContent = 'Proyek baru';

  const subtitleEl = document.createElement('p');
  subtitleEl.className = 'project-dialog-subtitle';
  subtitleEl.textContent = 'Atur folder kerja dan default agen untuk proyek ini.';

  headingWrap.append(titleEl, subtitleEl);

  const closeBtn = createUiButton({
    variant: 'ghost',
    size: 'sm',
    icon: 'x',
    iconSize: 16,
    ariaLabel: 'Tutup',
    className: 'dialog-close',
    onClick: () => close(),
  });

  header.append(headingWrap, closeBtn);

  const unavailableNote = document.createElement('p');
  unavailableNote.className = 'dialog-body project-dialog-unavailable';
  unavailableNote.textContent = 'Proyek tersimpan membutuhkan app terpasang atau mode bridge.';
  unavailableNote.hidden = true;

  const form = document.createElement('form');
  form.className = 'dialog-form project-dialog-form';
  form.noValidate = true;

  const body = document.createElement('div');
  body.className = 'project-dialog-body';

  // Section 1: Identity & folder
  const nameInput = createUiInput({
    id: 'proj-name',
    placeholder: 'Mis. StasiunAI',
    clearable: true,
  });
  nameInput.input.required = true;

  const pathInput = createUiInput({
    id: 'proj-path',
    placeholder: '/Users/nama/Developer/proyek',
    mono: true,
    icon: 'folder',
    spellcheck: false,
  });

  const browseBtn = createUiButton({
    label: 'Telusuri…',
    variant: 'secondary',
    size: 'md',
    className: 'btn-browse-folder',
    onClick: () => {
      handlers.onBrowseFolder?.(pathInput.value.trim(), (picked) => {
        pathInput.value = picked;
        pathInput.focus();
      });
    },
  });

  const pathRow = document.createElement('div');
  pathRow.className = 'form-path-row';
  pathRow.append(pathInput.el, browseBtn);

  const pathField = makeField('proj-path', 'Folder proyek (opsional)', pathRow);
  const folders = handlers.folders && handlers.onBrowseFolder
    ? createProjectFolders(handlers.folders, handlers.onBrowseFolder, path => { pathInput.value = path; })
    : null;
  const identitySection = createSettingsSection('Identitas');
  const shortcut = createUiSelect({
    id: 'proj-android', value: '',
    options: [
      { value: '', label: 'Otomatis untuk Expo' },
      { value: 'show', label: 'Selalu tampilkan' },
      { value: 'hide', label: 'Sembunyikan' },
    ],
  });
  identitySection.card.append(
    makeField('proj-name', 'Nama proyek', nameInput.el),
    pathField,
    makeField('proj-android', 'Tombol Perangkat Android', shortcut.el),
  );

  // Section 2: Agent defaults
  let inheritedAgent = 'claude';
  let cachedModelSuggestions: Array<{ value: string; label: string }> = [];

  const agentSelect = createUiSelect({
    id: 'proj-agent',
    value: '',
    options: [
      { value: '', label: 'Ikuti default global' },
      ...AGENTS.map((a) => ({ value: a.id, label: a.label })),
    ],
    onChange: () => syncAgentDependentControls(),
  });

  const modelInput = createUiInput({
    id: 'proj-model',
    placeholder: 'Opsional (ikuti default)',
    clearable: true,
    getSuggestions: () => cachedModelSuggestions,
  });

  const effortSelect = createUiSelect({
    id: 'proj-effort',
    value: '',
    options: [
      { value: '', label: 'Ikuti default global' },
      ...EFFORTS.map((e) => ({ value: e.id, label: e.label })),
    ],
  });

  const permSelect = createUiSelect({
    id: 'proj-perm',
    value: '',
    options: [
      { value: '', label: 'Ikuti default global' },
      ...PERMISSIONS.map((p) => ({ value: p.id, label: p.settingsLabel ?? p.label })),
    ],
  });

  const remoteSwitch = makeSwitchRow({
    id: 'proj-remote',
    title: 'Remote agent',
    desc: 'Khusus Antigravity',
    isCheckboxCompat: true,
  });
  remoteSwitch.row.classList.add('is-wide');

  const defaultsSection = createSettingsSection('Default agen', 'Kosongkan untuk mengikuti pengaturan global.');
  const defaultsGrid = document.createElement('div');
  defaultsGrid.className = 'settings-grid';
  defaultsGrid.append(
    makeField('proj-agent', 'Agen default', agentSelect.el),
    makeField('proj-model', 'Model default (opsional)', modelInput.el),
    makeField('proj-effort', 'Reasoning default', effortSelect.el),
    makeField('proj-perm', 'Preset izin', permSelect.el),
    remoteSwitch.row,
  );
  defaultsSection.card.append(defaultsGrid);

  // Section 3: Worktree
  const worktreeSwitch = makeSwitchRow({
    id: 'proj-worktree-auto',
    title: 'Buat worktree otomatis',
    desc: 'Saat folder proyek sedang dipakai chat lain.',
  });

  const carrySwitch = makeSwitchRow({
    id: 'proj-worktree-carry',
    title: 'Bawa perubahan lokal',
    desc: 'Salin perubahan yang belum di-commit ke worktree baru.',
  });

  const setupInput = createUiInput({
    id: 'proj-setup',
    placeholder: 'Mis. bun install',
    mono: true,
    spellcheck: false,
    describedBy: 'proj-setup-hint',
  });
  const setupField = makeField(
    'proj-setup',
    'Perintah setup (opsional)',
    setupInput.el,
    'Dijalankan sekali di worktree baru sebelum pesan pertama. Hanya satu perintah, tanpa && atau |.',
  );

  const worktreeSection = createSettingsSection('Worktree');
  worktreeSection.card.append(worktreeSwitch.row, carrySwitch.row, setupField);

  body.append(identitySection.section, ...(folders ? [folders.section] : []), defaultsSection.section, worktreeSection.section);

  const errorEl = document.createElement('p');
  errorEl.className = 'form-error';
  errorEl.setAttribute('role', 'alert');
  errorEl.hidden = true;

  const footer = document.createElement('div');
  footer.className = 'dialog-footer project-dialog-footer';

  const cancelBtn = createUiButton({
    label: 'Batal',
    variant: 'secondary',
    size: 'md',
    className: 'btn-secondary',
    onClick: () => close(),
  });

  const submitBtn = createUiButton({
    label: 'Buat proyek',
    variant: 'primary',
    size: 'md',
    type: 'submit',
    className: 'btn-primary',
  });

  const deleteNote = document.createElement('p');
  deleteNote.className = 'dialog-body';
  deleteNote.hidden = true;
  const deleteBtn = createUiButton({
    label: 'Hapus proyek…',
    variant: 'secondary',
    type: 'button',
    className: 'btn-secondary is-danger',
    async onClick() {
      if (!editingProject?.internalPath || !handlers.onDelete || submitBtn.disabled) return;
      if (deleteNote.hidden) {
        deleteNote.textContent = `Chat tetap tersimpan. Folder eksternal dan berkas internal tetap di lokasi asal. Penyimpanan internal: ${editingProject.internalPath}`;
        deleteNote.hidden = false;
        deleteNote.setAttribute('role', 'status');
        deleteBtn.textContent = 'Konfirmasi hapus proyek';
        return;
      }
      setButtonBusy(deleteBtn, true, 'Menghapus…');
      submitBtn.disabled = true;
      errorEl.hidden = true;
      try {
        await handlers.onDelete(editingProject.id);
        close();
      } catch (error) {
        errorEl.textContent = error instanceof Error ? error.message : 'Gagal menghapus proyek.';
        errorEl.hidden = false;
      } finally {
        setButtonBusy(deleteBtn, false);
        submitBtn.disabled = false;
      }
    },
  });
  footer.append(deleteBtn, cancelBtn, submitBtn);

  form.append(body, deleteNote, errorEl, footer);

  const lifecycle = manageDialog(dialog, titleEl, submitBtn, 'stasiun-projects-title');
  const { close } = lifecycle;
  dialog.addEventListener('close', () => { if (!dialog.open) folders?.show(null, false); });
  shell.append(header, unavailableNote, form);
  dialog.append(shell);
  mountPoint.appendChild(dialog);

  let editingProject: Project | null = null;
  const noModels: ModelInfo[] = [];
  let renderedModels: ModelInfo[] | undefined;

  function syncAgentDependentControls() {
    const agent = agentSelect.value || inheritedAgent;
    const isAgy = agent === 'agy';
    remoteSwitch.toggle.disabled = !isAgy;
    remoteSwitch.row.classList.toggle('is-disabled', !isAgy);

    const byAgent = handlers.getModelsByAgent?.() || {};
    const list = agent ? (byAgent[agent] || noModels) : Object.values(byAgent).flat();
    if (list === renderedModels) return;
    renderedModels = list;
    const seen = new Set<string>();
    const next: Array<{ value: string; label: string }> = [];
    for (const model of list) {
      if (!model?.id || seen.has(model.id)) continue;
      seen.add(model.id);
      next.push({ value: model.id, label: model.label || model.id });
    }
    cachedModelSuggestions = next;
  }

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (submitBtn.disabled || deleteBtn.disabled || folders?.busy) return;
    const name = nameInput.value.trim();
    const path = pathInput.value.trim();

    if (!name) {
      errorEl.textContent = 'Nama proyek wajib diisi.';
      errorEl.hidden = false;
      nameInput.focus();
      return;
    }
    if (folders?.awaitingLocation) {
      errorEl.textContent = 'Pilih dulu root repository atau folder pilihan, atau batalkan penambahan folder.';
      errorEl.hidden = false;
      return;
    }
    errorEl.hidden = true;
    setButtonBusy(submitBtn, true, editingProject ? 'Menyimpan…' : 'Membuat…');

    const payload: ProjectPayload = {
      name,
      path,
      ...(!editingProject && folders ? { additionalFolders: folders.additionalPaths() } : {}),
      defaultAgent: agentSelect.value || null,
      defaultModel: modelInput.value.trim() || null,
      defaultEffort: effortSelect.value || null,
      permission: permSelect.value || null,
      remote: !remoteSwitch.toggle.disabled && remoteSwitch.toggle.checked,
      worktreePolicy: worktreeSwitch.toggle.checked ? 'auto' : 'ask',
      worktreeCarryChanges: carrySwitch.toggle.checked,
      setupCommand: setupInput.value.trim() || null,
    };

    try {
      if (editingProject) {
        await handlers.onUpdate(editingProject.id, payload);
      } else {
        const id = await handlers.onCreate(payload);
        if (id) await afterCreate?.(id);
      }
      if (shortcut.value !== androidSetting(path, 'shortcut')) {
        saveAndroidSetting(path, 'shortcut', shortcut.value);
        window.dispatchEvent(new Event('android-settings'));
      }
      setButtonBusy(submitBtn, false);
      close();
    } catch (error) {
      errorEl.textContent = error instanceof Error ? error.message : 'Gagal menyimpan proyek.';
      errorEl.hidden = false;
    } finally {
      setButtonBusy(submitBtn, false);
    }
  });

  function open({ project = null, storageReady = true, globalAgent = 'claude', onCreated }: {
    onCreated?: (id: string) => Promise<void>;
    project?: Project | null;
    storageReady?: boolean;
    globalAgent?: string;
  } = {}) {
    if (dialog.open) return;
    afterCreate = onCreated;
    inheritedAgent = globalAgent;
    editingProject = project;
    pathField.hidden = Boolean(folders);
    folders?.show(project, storageReady);
    deleteNote.hidden = true;
    deleteBtn.hidden = !project?.internalPath || !handlers.onDelete;
    deleteBtn.textContent = 'Hapus proyek…';
    titleEl.textContent = project ? 'Edit proyek' : 'Proyek baru';
    subtitleEl.textContent = project
      ? 'Perbarui folder kerja dan default agen proyek ini.'
      : 'Atur folder kerja dan default agen untuk proyek ini.';
    submitBtn.textContent = project ? 'Simpan' : 'Buat proyek';
    errorEl.hidden = true;
    errorEl.textContent = '';

    unavailableNote.hidden = storageReady;
    form.hidden = !storageReady;

    if (storageReady) {
      nameInput.value = project?.name || '';
      pathInput.value = project?.path || '';
      shortcut.value = androidSetting(project?.path || '', 'shortcut');
      agentSelect.value = project?.defaultAgent || '';
      modelInput.value = project?.defaultModel || '';
      effortSelect.value = project?.defaultEffort || '';
      permSelect.value = project?.permission ? normalizePermission(project.permission) : '';
      remoteSwitch.toggle.checked = Boolean(project?.remote);
      worktreeSwitch.toggle.checked = project?.worktreePolicy === 'auto';
      carrySwitch.toggle.checked = Boolean(project?.worktreeCarryChanges);
      setupInput.value = project?.setupCommand || '';
      syncAgentDependentControls();
    }

    lifecycle.open(storageReady ? nameInput.input : closeBtn);
  }

  return { open, close };
}
