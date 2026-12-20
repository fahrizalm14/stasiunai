// Project creation and editing <dialog> component.

import { AGENTS, EFFORTS, PERMISSIONS } from './agents.js';
import { normalizePermission } from './state.js';
import { manageDialog } from './dialog-lifecycle.js';
import { setButtonBusy } from './spinner.js';

/**
 * Create an accessible in-page dialog for creating or editing a project.
 * @param {HTMLElement} mountPoint
 * @param {{
 *   getModelsByAgent: () => Record<string, import('./agents.js').ModelInfo[]>,
 *   onBrowseFolder?: (currentPath: string, onPicked: (path: string) => void) => void,
 *   onCreate: (input: any) => Promise<void>,
 *   onUpdate: (id: string, patch: any) => Promise<void>,
 * }} handlers
 */
export function createProjectDialog(mountPoint, handlers) {
  const dialog = document.createElement('dialog');
  dialog.className = 'stasiun-dialog stasiun-form-dialog';

  const header = document.createElement('div');
  header.className = 'dialog-header';

  const titleEl = document.createElement('h2');
  titleEl.className = 'dialog-title';
  titleEl.textContent = 'Proyek baru';

  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'dialog-close';
  closeBtn.setAttribute('aria-label', 'Tutup');
  closeBtn.textContent = '✕';
  closeBtn.addEventListener('click', () => close());

  header.append(titleEl, closeBtn);

  const unavailableNote = document.createElement('p');
  unavailableNote.className = 'dialog-body';
  unavailableNote.textContent = 'Proyek tersimpan membutuhkan app terpasang atau mode bridge.';
  unavailableNote.hidden = true;

  const form = document.createElement('form');
  form.className = 'dialog-form';
  form.noValidate = true;

  /** @param {string} id @param {string} labelText @param {HTMLElement} control */
  function makeField(id, labelText, control) {
    const field = document.createElement('div');
    field.className = 'form-field';
    const label = document.createElement('label');
    label.className = 'form-label';
    label.htmlFor = id;
    label.textContent = labelText;
    control.id = id;
    field.append(label, control);
    return field;
  }

  const nameInput = document.createElement('input');
  nameInput.type = 'text';
  nameInput.className = 'form-input';
  nameInput.placeholder = 'Mis. StasiunAI';
  nameInput.required = true;

  const pathRow = document.createElement('div');
  pathRow.className = 'form-path-row';

  const pathInput = document.createElement('input');
  pathInput.type = 'text';
  pathInput.id = 'proj-path';
  pathInput.className = 'form-input form-input-mono';
  pathInput.placeholder = '/Users/nama/Developer/proyek';
  pathInput.spellcheck = false;
  pathInput.required = true;

  const browseBtn = document.createElement('button');
  browseBtn.type = 'button';
  browseBtn.className = 'btn-browse-folder';
  browseBtn.textContent = 'Telusuri…';
  browseBtn.addEventListener('click', () => {
    handlers.onBrowseFolder?.(pathInput.value.trim(), (picked) => {
      pathInput.value = picked;
      pathInput.focus();
    });
  });

  pathRow.append(pathInput, browseBtn);

  const agentSelect = document.createElement('select');
  agentSelect.className = 'form-select';
  const globalAgentOpt = document.createElement('option');
  globalAgentOpt.value = '';
  globalAgentOpt.textContent = 'Ikuti default global';
  agentSelect.appendChild(globalAgentOpt);
  for (const agent of AGENTS) {
    const opt = document.createElement('option');
    opt.value = agent.id;
    opt.textContent = agent.label;
    agentSelect.appendChild(opt);
  }

  const modelListId = 'stasiun-project-model-list';
  const modelDatalist = document.createElement('datalist');
  modelDatalist.id = modelListId;

  const modelInput = document.createElement('input');
  modelInput.type = 'text';
  modelInput.className = 'form-input';
  modelInput.placeholder = 'Opsional (ikuti default)';
  modelInput.setAttribute('list', modelListId);

  const effortSelect = document.createElement('select');
  effortSelect.className = 'form-select';
  const globalEffortOpt = document.createElement('option');
  globalEffortOpt.value = '';
  globalEffortOpt.textContent = 'Ikuti default global';
  effortSelect.appendChild(globalEffortOpt);
  for (const effort of EFFORTS) {
    const opt = document.createElement('option');
    opt.value = effort.id;
    opt.textContent = effort.label;
    effortSelect.appendChild(opt);
  }

  const permSelect = document.createElement('select');
  permSelect.className = 'form-select';
  const globalPermOpt = document.createElement('option');
  globalPermOpt.value = '';
  globalPermOpt.textContent = 'Ikuti default global';
  permSelect.appendChild(globalPermOpt);
  for (const perm of PERMISSIONS) {
    const opt = document.createElement('option');
    opt.value = perm.id;
    opt.textContent = perm.settingsLabel ?? perm.label;
    permSelect.appendChild(opt);
  }

  const remoteRow = document.createElement('label');
  remoteRow.className = 'form-checkbox-row';
  const remoteInput = document.createElement('input');
  remoteInput.type = 'checkbox';
  remoteInput.className = 'form-checkbox';
  const remoteText = document.createElement('span');
  remoteText.textContent = 'Remote agent (khusus Antigravity)';
  remoteRow.append(remoteInput, remoteText);

  const worktreeRow = document.createElement('label');
  worktreeRow.className = 'form-checkbox-row';
  const worktreeInput = document.createElement('input');
  worktreeInput.type = 'checkbox';
  worktreeInput.className = 'form-checkbox';
  const worktreeText = document.createElement('span');
  worktreeText.textContent = 'Buat worktree otomatis saat folder sedang dipakai chat lain';
  worktreeRow.append(worktreeInput, worktreeText);

  const carryRow = document.createElement('label');
  carryRow.className = 'form-checkbox-row';
  const carryInput = document.createElement('input');
  carryInput.type = 'checkbox';
  carryInput.className = 'form-checkbox';
  const carryText = document.createElement('span');
  carryText.textContent = 'Bawa perubahan lokal yang belum di-commit ke worktree baru';
  carryRow.append(carryInput, carryText);

  const setupInput = document.createElement('input');
  setupInput.type = 'text';
  setupInput.className = 'form-input form-input-mono';
  setupInput.placeholder = 'Mis. bun install';
  setupInput.spellcheck = false;
  const setupField = makeField('proj-setup', 'Perintah setup (opsional)', setupInput);
  const setupHint = document.createElement('p');
  setupHint.className = 'form-hint';
  setupHint.id = 'proj-setup-hint';
  setupHint.textContent = 'Dijalankan sekali di worktree baru sebelum pesan pertama. Hanya satu perintah, tanpa && atau |. Hasilnya tampil sebagai langkah kerja.';
  setupInput.setAttribute('aria-describedby', setupHint.id);
  setupField.append(setupHint);

  // Worktree options share one card so the setup hint reads as part of that group.
  const worktreeGroup = document.createElement('section');
  worktreeGroup.className = 'settings-section project-worktree-group';
  const worktreeTitle = document.createElement('h3');
  worktreeTitle.className = 'settings-section-title';
  worktreeTitle.textContent = 'Worktree';
  const worktreeCard = document.createElement('div');
  worktreeCard.className = 'settings-card';
  worktreeCard.append(worktreeRow, carryRow, setupField);
  worktreeGroup.append(worktreeTitle, worktreeCard);

  const errorEl = document.createElement('p');
  errorEl.className = 'form-error';
  errorEl.setAttribute('role', 'alert');
  errorEl.hidden = true;

  const footer = document.createElement('div');
  footer.className = 'dialog-footer';

  const cancelBtn = document.createElement('button');
  cancelBtn.type = 'button';
  cancelBtn.className = 'btn-secondary';
  cancelBtn.textContent = 'Batal';
  cancelBtn.addEventListener('click', () => close());

  const submitBtn = document.createElement('button');
  submitBtn.type = 'submit';
  submitBtn.className = 'btn-primary';
  submitBtn.textContent = 'Buat proyek';

  footer.append(cancelBtn, submitBtn);

  const pathField = document.createElement('div');
  pathField.className = 'form-field';
  const pathLabel = document.createElement('label');
  pathLabel.className = 'form-label';
  pathLabel.htmlFor = 'proj-path';
  pathLabel.textContent = 'Folder proyek';
  pathField.append(pathLabel, pathRow);

  form.append(
    makeField('proj-name', 'Nama proyek', nameInput),
    pathField,
    makeField('proj-agent', 'Agen default', agentSelect),
    makeField('proj-model', 'Model default (opsional)', modelInput),
    modelDatalist,
    makeField('proj-effort', 'Reasoning default', effortSelect),
    makeField('proj-perm', 'Preset izin', permSelect),
    remoteRow,
    worktreeGroup,
    errorEl,
    footer,
  );

  const lifecycle = manageDialog(dialog, titleEl, submitBtn, 'stasiun-projects-title');
  const { close } = lifecycle;
  dialog.append(header, unavailableNote, form);
  mountPoint.appendChild(dialog);

  /** @type {import('./state.js').Project | null} */
  let editingProject = null;

  let inheritedAgent = 'claude';
  const noModels = [];
  /** @type {{id: string, label?: string}[] | undefined} */
  let renderedModels;

  function syncAgentDependentControls() {
    const agent = agentSelect.value || inheritedAgent;
    const isAgy = agent === 'agy';
    remoteInput.disabled = !isAgy;

    remoteRow.classList.toggle('is-disabled', !isAgy);

    const byAgent = handlers.getModelsByAgent?.() || {};
    const list = agent ? (byAgent[agent] || noModels) : Object.values(byAgent).flat();
    if (list === renderedModels) return;
    renderedModels = list;
    const seen = new Set();
    const frag = document.createDocumentFragment();
    for (const model of list) {
      if (!model?.id || seen.has(model.id)) continue;
      seen.add(model.id);
      const opt = document.createElement('option');
      opt.value = model.id;
      opt.label = model.label || model.id;
      frag.appendChild(opt);
    }
    modelDatalist.replaceChildren(frag);
  }

  agentSelect.addEventListener('change', syncAgentDependentControls);

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (submitBtn.disabled) return;
    const name = nameInput.value.trim();
    const path = pathInput.value.trim();

    if (!name) {
      errorEl.textContent = 'Nama proyek wajib diisi.';
      errorEl.hidden = false;
      nameInput.focus();
      return;
    }
    if (!path) {
      errorEl.textContent = 'Folder proyek wajib diisi.';
      errorEl.hidden = false;
      pathInput.focus();
      return;
    }

    errorEl.hidden = true;
    setButtonBusy(submitBtn, true, editingProject ? 'Menyimpan…' : 'Membuat…');

    const payload = {
      name,
      path,
      defaultAgent: agentSelect.value || null,
      defaultModel: modelInput.value.trim() || null,
      defaultEffort: effortSelect.value || null,
      permission: permSelect.value || null,
      remote: !remoteInput.disabled && remoteInput.checked,
      worktreePolicy: worktreeInput.checked ? 'auto' : 'ask',
      worktreeCarryChanges: carryInput.checked,
      setupCommand: setupInput.value.trim() || null,
    };

    try {
      if (editingProject) {
        await handlers.onUpdate(editingProject.id, payload);
      } else {
        await handlers.onCreate(payload);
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

  /**
   * @param {{ project?: import('./state.js').Project | null, storageReady?: boolean, globalAgent?: string }} [opts]
   */
  function open({ project = null, storageReady = true, globalAgent = 'claude' } = {}) {
    if (dialog.open) return;
    inheritedAgent = globalAgent;
    editingProject = project;
    titleEl.textContent = project ? 'Edit proyek' : 'Proyek baru';
    submitBtn.textContent = project ? 'Simpan' : 'Buat proyek';
    errorEl.hidden = true;
    errorEl.textContent = '';

    unavailableNote.hidden = storageReady;
    form.hidden = !storageReady;

    if (storageReady) {
      nameInput.value = project?.name || '';
      pathInput.value = project?.path || '';
      agentSelect.value = project?.defaultAgent || '';
      modelInput.value = project?.defaultModel || '';
      effortSelect.value = project?.defaultEffort || '';
      permSelect.value = project?.permission ? normalizePermission(project.permission) : '';
      remoteInput.checked = Boolean(project?.remote);
      worktreeInput.checked = project?.worktreePolicy === 'auto';
      carryInput.checked = Boolean(project?.worktreeCarryChanges);
      setupInput.value = project?.setupCommand || '';
      syncAgentDependentControls();
    }

    lifecycle.open(storageReady ? nameInput : closeBtn);
  }

  return { open, close };
}
