import { createUiButton, createUiTextField, createUiTextarea } from './primitives.js';
// Worktree actions in the Changes tab: handoff to the project folder, branch, and pull request.

import {
  createBranch, createPullRequest, currentBranch, handoffToProject, suggestBranchName,
} from '../core/worktree-return.js';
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

function createActionDialog(host: HTMLElement) {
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

  const ctrl = manageDialog(dialog, titleEl, confirmBtn, 'worktree-action-title');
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

  const buttons = document.createElement('div');
  buttons.className = 'panel-worktree-buttons';

  const handoffBtn = createUiButton({ variant: 'ghost', className: 'panel-btn-ghost' });
  handoffBtn.textContent = 'Handoff ke folder proyek';

  const branchBtn = createUiButton({ variant: 'ghost', className: 'panel-btn-ghost' });
  branchBtn.textContent = 'Buat branch';

  const prBtn = createUiButton({ variant: 'ghost', className: 'panel-btn-ghost' });
  prBtn.textContent = 'Buat PR';

  buttons.append(handoffBtn, branchBtn, prBtn);
  section.append(head, pathEl, buttons);
  container.appendChild(section);

  const dialog = createActionDialog(dialogHost);

  let worktree: Worktree | null = null;
  let title = '';
  let branch: string | null = null;
  let branchSeq = 0;

  function render() {
    section.hidden = !worktree?.path;
    if (!worktree?.path) return;
    const base = worktree.base ? worktree.base.slice(0, 7) : '';
    metaEl.textContent = `${branch ? `Branch ${branch}` : 'HEAD terlepas'}${base ? ` · ${base}` : ''}`;
    pathEl.textContent = worktree.path;
    pathEl.title = worktree.path;
    const platform = getPlatform();
    handoffBtn.disabled = !platform;
    branchBtn.disabled = !platform;
    prBtn.disabled = !platform;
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
    setWorktree(next: Worktree | null, conversationTitle = '') {
      title = conversationTitle || '';
      const nextPath = next?.path ?? '';
      if ((worktree?.path ?? '') === nextPath) return;
      worktree = next ? { ...next } : null;
      branch = null;
      branchSeq++;
      dialog.close();
      render();
      if (worktree) void refreshBranch();
    },
    refreshBranch,
    closeDialog() { dialog.close(); },
    /** Opens the create-PR dialog, the same one the button in this section uses. */
    openPullRequest() { prBtn.click(); },
  };
}
