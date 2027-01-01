import { createUiButton, createUiSwitch, createUiTextField, createUiTextarea } from './primitives.js';
// Worktree actions in the Changes tab: handoff to the project folder, branch, and pull request.

import {
  createBranch, createPullRequest, currentBranch, handoffToProject, suggestBranchName,
} from '../core/worktree-return.js';
import {
  handoffWorktreeGroup, inspectGroupHandoff, type GroupHandoffCandidate, type WorktreeGroupMember,
} from '../core/worktree-group.js';
import type { Worktree } from '../core/worktree.js';
import type { Platform } from '../platform/contract.js';
import { manageDialog } from './dialog-lifecycle.js';

interface ActionField {
  name: string;
  label: string;
  value?: string;
  placeholder?: string;
  multiline?: boolean;
}

interface ActionDialogOptions {
  title: string;
  description: string[];
  fields?: ActionField[];
  confirmLabel: string;
  onSubmit: (values: Record<string, string>) => Promise<void>;
}

export function createActionDialog(host: HTMLElement, titleId = 'worktree-action-title') {
  const dialog = document.createElement('dialog');
  dialog.className = 'stasiun-dialog panel-confirm-dialog worktree-action-dialog';

  const titleEl = document.createElement('h2');
  titleEl.className = 'dialog-title';

  const bodyEl = document.createElement('div');
  bodyEl.className = 'dialog-body worktree-action-body';

  const descEl = document.createElement('div');
  descEl.className = 'worktree-action-desc';

  const fieldsEl = document.createElement('div');
  fieldsEl.className = 'worktree-action-fields';

  const errorEl = document.createElement('p');
  errorEl.className = 'panel-status-msg is-error';
  errorEl.hidden = true;

  const actionsEl = document.createElement('div');
  actionsEl.className = 'dialog-footer';

  const cancelBtn = createUiButton({ variant: 'secondary', className: 'btn-secondary' });
  cancelBtn.textContent = 'Batal';

  const confirmBtn = createUiButton({ variant: 'primary', className: 'btn-primary' });

  actionsEl.append(cancelBtn, confirmBtn);
  bodyEl.append(descEl, fieldsEl);
  dialog.append(titleEl, bodyEl, errorEl, actionsEl);
  host.appendChild(dialog);

  const ctrl = manageDialog(dialog, titleEl, confirmBtn, titleId);
  cancelBtn.addEventListener('click', () => ctrl.close());

  let current: {
    fields: Array<{ name: string; input: HTMLInputElement | HTMLTextAreaElement }>;
    onSubmit: (values: Record<string, string>) => Promise<void>;
  } | null = null;

  function setBusy(busy: boolean) {
    confirmBtn.disabled = busy;
    cancelBtn.disabled = busy;
  }

  confirmBtn.addEventListener('click', async () => {
    if (!current || confirmBtn.disabled) return;
    const values = Object.fromEntries(current.fields.map(({ name, input }) => [name, input.value]));
    const action = current;
    setBusy(true);
    errorEl.hidden = true;
    try {
      await action.onSubmit(values);
      if (current === action) {
        setBusy(false);
        ctrl.close();
      }
    } catch (error) {
      if (current === action) {
        errorEl.textContent = (error instanceof Error && error.message) || 'Aksi worktree gagal. Coba lagi.';
        errorEl.hidden = false;
      }
    } finally {
      if (current === action) setBusy(false);
    }
  });

  return {
    open(options: ActionDialogOptions) {
      titleEl.textContent = options.title;
      descEl.replaceChildren(...options.description.map((text) => {
        const p = document.createElement('p');
        p.textContent = text;
        return p;
      }));
      const fields = (options.fields || []).map((field) => {
        const row = document.createElement('label');
        row.className = 'worktree-action-field';
        const label = document.createElement('span');
        label.className = 'worktree-action-label';
        label.textContent = field.label;
        let input: HTMLInputElement | HTMLTextAreaElement;
        if (field.multiline) {
          const area = createUiTextarea('panel-input');
          area.rows = 4;
          input = area;
        } else {
          const textInput = createUiTextField('text');
          input = textInput;
        }
        input.className = 'panel-input';
        input.value = field.value ?? '';
        if (field.placeholder) input.placeholder = field.placeholder;
        row.append(label, input);
        return { name: field.name, input, row };
      });
      fieldsEl.replaceChildren(...fields.map(field => field.row));
      fieldsEl.hidden = fields.length === 0;
      errorEl.hidden = true;
      confirmBtn.textContent = options.confirmLabel;
      current = {
        fields: fields.map(({ name, input }) => ({ name, input })),
        onSubmit: options.onSubmit,
      };
      setBusy(false);
      ctrl.open(fields[0]?.input ?? cancelBtn);
    },
    close() { current = null; setBusy(false); ctrl.close(); },
  };
}

export interface WorktreeActionsDeps {
  dialogHost: HTMLElement;
  getPlatform: () => Platform | null;
  setStatus: (message: string, isError?: boolean) => void;
  capturePullRequestOrigin?: () => ((url: string, title: string) => Promise<void>) | undefined;
}

/**
 * Mount the worktree action bar. It stays hidden for chats that work in the project folder.
 */
export function createWorktreeActions(container: HTMLElement, { dialogHost, getPlatform, setStatus, capturePullRequestOrigin }: WorktreeActionsDeps) {
  const section = document.createElement('section');
  section.className = 'panel-worktree-actions';
  section.hidden = true;

  const head = document.createElement('div');
  head.className = 'panel-worktree-head';
  const titleEl = document.createElement('span');
  titleEl.className = 'panel-worktree-title';
  titleEl.textContent = 'Worktree Git';
  const metaEl = document.createElement('span');
  metaEl.className = 'panel-worktree-meta';
  head.append(titleEl, metaEl);

  const pathEl = document.createElement('span');
  pathEl.className = 'panel-worktree-meta';

  const groupListEl = document.createElement('ul');
  groupListEl.className = 'panel-worktree-group-list';
  groupListEl.hidden = true;

  const buttons = document.createElement('div');
  buttons.className = 'panel-worktree-buttons';

  const handoffBtn = createUiButton({ variant: 'ghost', className: 'panel-btn-ghost' });
  handoffBtn.textContent = 'Handoff ke folder proyek';

  const branchBtn = createUiButton({ variant: 'ghost', className: 'panel-btn-ghost' });
  branchBtn.textContent = 'Buat branch';

  const prBtn = createUiButton({ variant: 'ghost', className: 'panel-btn-ghost' });
  prBtn.textContent = 'Buat PR';

  buttons.append(handoffBtn, branchBtn, prBtn);
  section.append(head, pathEl, groupListEl, buttons);
  container.appendChild(section);

  const dialog = createActionDialog(dialogHost);

  const groupDialogEl = document.createElement('dialog');
  groupDialogEl.className = 'stasiun-dialog panel-confirm-dialog worktree-action-dialog';
  const groupTitleEl = document.createElement('h2');
  groupTitleEl.className = 'dialog-title';
  const groupBodyEl = document.createElement('div');
  groupBodyEl.className = 'dialog-body worktree-action-body';
  const groupErrorEl = document.createElement('p');
  groupErrorEl.className = 'panel-status-msg is-error';
  groupErrorEl.hidden = true;
  const groupFooterEl = document.createElement('div');
  groupFooterEl.className = 'dialog-footer';
  const groupCancelBtn = createUiButton({ variant: 'secondary', className: 'btn-secondary' });
  groupCancelBtn.textContent = 'Batal';
  const groupConfirmBtn = createUiButton({ variant: 'primary', className: 'btn-primary' });
  groupConfirmBtn.textContent = 'Terapkan repo terpilih';
  groupFooterEl.append(groupCancelBtn, groupConfirmBtn);
  groupDialogEl.append(groupTitleEl, groupBodyEl, groupErrorEl, groupFooterEl);
  dialogHost.appendChild(groupDialogEl);
  const groupDialogCtrl = manageDialog(groupDialogEl, groupTitleEl, groupConfirmBtn, 'worktree-group-handoff-title');
  groupCancelBtn.addEventListener('click', () => groupDialogCtrl.close());

  let worktree: Worktree | null = null;
  let groupMembers: WorktreeGroupMember[] = [];
  let title = '';
  let branch: string | null = null;
  let branchSeq = 0;

  function render() {
    section.hidden = !worktree?.path;
    if (!worktree?.path) return;
    const base = worktree.base ? worktree.base.slice(0, 7) : '';
    const isGroup = groupMembers.length > 1;
    titleEl.textContent = isGroup ? `Grup Worktree (${groupMembers.length} repo)` : 'Worktree Git';
    metaEl.textContent = `${branch ? `Branch ${branch}` : 'HEAD terlepas'}${base ? ` · ${base}` : ''}`;
    pathEl.textContent = worktree.path;
    pathEl.title = worktree.path;
    if (isGroup) {
      groupListEl.replaceChildren(...groupMembers.map(member => {
        const li = document.createElement('li');
        li.className = 'panel-worktree-group-item';
        const nameSpan = document.createElement('span');
        nameSpan.className = 'panel-worktree-group-name';
        nameSpan.textContent = member.name;
        const mapSpan = document.createElement('span');
        mapSpan.className = 'panel-worktree-meta';
        mapSpan.textContent = ` → ${member.worktreePath}`;
        mapSpan.title = `${member.originPath} → ${member.worktreePath}`;
        li.append(nameSpan, mapSpan);
        return li;
      }));
      groupListEl.hidden = false;
    } else {
      groupListEl.replaceChildren();
      groupListEl.hidden = true;
    }
    const platform = getPlatform();
    handoffBtn.disabled = !platform;
    branchBtn.disabled = !platform;
    prBtn.disabled = !platform;
  }

  let groupSubmitHandler: (() => Promise<void>) | null = null;
  groupConfirmBtn.addEventListener('click', async () => {
    if (!groupSubmitHandler || groupConfirmBtn.disabled) return;
    groupConfirmBtn.disabled = true;
    groupCancelBtn.disabled = true;
    groupErrorEl.hidden = true;
    try {
      await groupSubmitHandler();
      groupDialogCtrl.close();
    } catch (error) {
      groupErrorEl.textContent = error instanceof Error && error.message ? error.message : 'Handoff grup gagal.';
      groupErrorEl.hidden = false;
    } finally {
      groupConfirmBtn.disabled = false;
      groupCancelBtn.disabled = false;
    }
  });

  function openGroupHandoffDialog(platform: Platform, members: WorktreeGroupMember[], candidates: GroupHandoffCandidate[]) {
    groupTitleEl.textContent = 'Handoff grup worktree ke folder proyek';
    const desc = document.createElement('p');
    desc.textContent = 'Pilih repositori yang ingin diterapkan kembali ke folder asalnya. Repo dengan konflik dinonaktifkan agar perubahan di folder asal tidak tertimpa.';
    const list = document.createElement('div');
    list.className = 'worktree-group-handoff-list';
    const switches: Array<{ folderId: string; control: ReturnType<typeof createUiSwitch> }> = [];
    for (const candidate of candidates) {
      const row = document.createElement('div');
      row.className = 'worktree-group-handoff-row';
      const canApply = candidate.hasChanges && !candidate.conflict;
      const statusText = candidate.conflict
        ? `Konflik: ${candidate.conflict}`
        : candidate.hasChanges
          ? `Siap diterapkan ke ${candidate.originPath}`
          : `Tidak ada perubahan (${candidate.originPath})`;
      const control = createUiSwitch({
        checked: canApply,
        disabled: !canApply,
        label: candidate.name,
        ariaLabel: `Handoff ${candidate.name}`,
      });
      const infoEl = document.createElement('span');
      infoEl.className = 'panel-worktree-meta';
      infoEl.textContent = statusText;
      row.append(control.el, infoEl);
      list.append(row);
      switches.push({ folderId: candidate.folderId, control });
    }
    groupBodyEl.replaceChildren(desc, list);
    groupErrorEl.hidden = true;
    groupSubmitHandler = async () => {
      const selectedIds = switches.filter(item => item.control.checked).map(item => item.folderId);
      if (!selectedIds.length) throw new Error('Pilih minimal satu repositori tanpa konflik untuk di-handoff.');
      const results = await handoffWorktreeGroup(platform, members, selectedIds);
      const okCount = results.filter(r => r.ok).length;
      const failed = results.filter(r => !r.ok);
      if (failed.length) {
        const detail = failed.map(f => `${f.name}: ${f.error ?? 'gagal'}`).join('; ');
        setStatus(`Handoff selesai sebagian (${okCount}/${results.length}). Gagal: ${detail}`, true);
      } else {
        setStatus(`Handoff selesai untuk ${okCount} repositori.`);
      }
    };
    groupDialogCtrl.open(groupConfirmBtn);
  }

  async function refreshBranch() {
    const seq = ++branchSeq;
    const platform = getPlatform();
    const path = worktree?.path;
    if (!platform || !path) {
      branch = null;
      render();
      return;
    }
    const next = await currentBranch(platform, path).catch(() => null);
    if (seq !== branchSeq || worktree?.path !== path) return;
    branch = next;
    render();
  }

  handoffBtn.addEventListener('click', () => {
    const platform = getPlatform();
    const current = worktree ? { ...worktree } : null;
    if (!platform || !current) return;
    setStatus('');
    if (groupMembers.length > 1) {
      const snapshotMembers = [...groupMembers];
      void inspectGroupHandoff(platform, snapshotMembers)
        .then(candidates => openGroupHandoffDialog(platform, snapshotMembers, candidates))
        .catch(error => setStatus(error instanceof Error ? error.message : 'Gagal memeriksa konflik handoff grup.', true));
      return;
    }
    dialog.open({
      title: 'Handoff ke folder proyek?',
      description: [
        `Perubahan di worktree, termasuk commit di atas commit dasar, akan diterapkan ke ${current.repo}.`,
        'Folder asal tidak ditimpa bila ada konflik; handoff dibatalkan sebelum ada file yang diubah. '
          + 'Perubahan di worktree tetap ada setelah handoff.',
      ],
      confirmLabel: 'Terapkan ke folder proyek',
      onSubmit: async () => {
        const result = await handoffToProject(platform, current);
        const applied = result.applied ? 'perubahan terlacak diterapkan' : '';
        const copied = result.copied ? `${result.copied} file baru disalin` : '';
        const parts = [applied, copied].filter(Boolean).join(' dan ');
        setStatus(`Handoff selesai: ${parts || 'tidak ada perubahan'} di folder proyek.`);
      },
    });
  });

  branchBtn.addEventListener('click', () => {
    const platform = getPlatform();
    const current = worktree ? { ...worktree } : null;
    if (!platform || !current) return;
    setStatus('');
    dialog.open({
      title: 'Buat branch di worktree?',
      description: [
        branch
          ? `Worktree saat ini memakai branch ${branch}. Branch baru akan dimulai dari commit terakhir.`
          : 'HEAD worktree saat ini terlepas. Branch baru menyimpan commit di worktree agar bisa di-push atau dibuatkan PR.',
      ],
      fields: [{
        name: 'branch',
        label: 'Nama branch',
        value: suggestBranchName(title),
        placeholder: 'worktree/nama-chat',
      }],
      confirmLabel: 'Buat branch',
      onSubmit: async ({ branch: name }) => {
        const result = await createBranch(platform, current.path, name);
        branch = result.branch;
        render();
        setStatus(`Branch ${result.branch} dibuat di worktree.`);
      },
    });
  });

  prBtn.addEventListener('click', () => {
    const platform = getPlatform();
    const current = worktree ? { ...worktree } : null;
    if (!platform || !current) return;
    const recordCreated = capturePullRequestOrigin?.();
    const originSequence = branchSeq;
    setStatus('');
    dialog.open({
      title: 'Buat pull request?',
      description: [
        branch
          ? `Branch ${branch} akan di-push ke origin dan pull request dibuat dengan GitHub CLI (gh).`
          : 'Worktree masih di HEAD terlepas. Buat branch terlebih dahulu sebelum membuat pull request.',
        'Semua perubahan lokal harus sudah di-commit; PR dibuat lewat gh yang sudah login di komputer ini.',
      ],
      fields: [
        { name: 'title', label: 'Judul PR', value: title || 'Perubahan dari worktree', placeholder: 'Judul pull request' },
        { name: 'body', label: 'Deskripsi (opsional)', multiline: true, placeholder: 'Ringkasan perubahan' },
      ],
      confirmLabel: 'Buat PR',
      onSubmit: async ({ title: prTitle, body }) => {
        const result = await createPullRequest(platform, {
          cwd: current.path, title: prTitle, body, repo: current.repo,
        });
        let stored = true;
        try { await recordCreated?.(result.url, prTitle.trim()); } catch { stored = false; }
        if (worktree?.path === current.path && branchSeq === originSequence) {
          branch = result.branch;
          render();
          setStatus(stored ? `Pull request dibuat: ${result.url}` : `Riwayat gagal disimpan. Pull request dibuat: ${result.url}`, !stored);
        }
      },
    });
  });

  return {
    setWorktree(next: Worktree | null, conversationTitle = '', nextGroupMembers: WorktreeGroupMember[] = []) {
      title = conversationTitle || '';
      const nextPath = next?.path ?? '';
      const prevGroupKey = groupMembers.map(m => `${m.folderId}:${m.worktreePath}`).join('|');
      const nextGroupKey = nextGroupMembers.map(m => `${m.folderId}:${m.worktreePath}`).join('|');
      if ((worktree?.path ?? '') === nextPath && prevGroupKey === nextGroupKey) return;
      worktree = next ? { ...next } : null;
      groupMembers = [...nextGroupMembers];
      branch = null;
      branchSeq++;
      dialog.close();
      groupDialogCtrl.close();
      render();
      if (worktree) void refreshBranch();
    },
    refreshBranch,
    closeDialog() { dialog.close(); groupDialogCtrl.close(); },
    /** Opens the create-PR dialog, the same one the button in this section uses. */
    openPullRequest() { prBtn.click(); },
  };
}
