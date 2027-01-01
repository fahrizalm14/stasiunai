import { createUiButton } from './primitives.js';
// Composer pill next to the folder pill: shows whether the chat works in its own folder or in a
// separate Git worktree, and opens a menu to switch, remove, or recover it. Works for new and ongoing chats.

import { createIcon } from './icons.js';
import { t } from '../core/i18n/index.js';
import { formatCwdLabel } from './time.js';
import { explainWorktreeNonGitExclusions, resolveFolderScope } from '../core/folder-scope.js';
import { worktreeGroupMembersFor } from './worktree-group-helpers.js';
import type { Conversation, Project } from './state.js';
import type { PopoverMenuItem } from './popover.js';
import type { ToastOptions } from './toast.js';
import type { createWorktreeDialog } from './worktree-dialog.js';

export interface WorktreePillController {
  busy: (conv: Conversation) => boolean;
  carriesByDefault?: (conv: Conversation) => boolean;
  moveToWorktree: (conv: Conversation, opts: { carryChanges: boolean }) => Promise<{ dirty?: boolean; carried?: boolean } | void>;
  blocks: (conv: Conversation) => Promise<string[]>;
  ignoredFiles?: (conv: Conversation) => Promise<string[]>;
  remove: (conv: Conversation, opts?: { acceptedIgnored?: string[] }) => Promise<string[]>;
  queuedInWorktree?: (conv: Conversation) => unknown[];
  originPath?: (conv: Conversation) => string;
  recover: (conv: Conversation, target: 'recreate' | 'project', opts?: { queued?: 'move' | 'cancel' }) => Promise<void>;
  recoverMember?: (conv: Conversation, worktreePath: string) => Promise<void>;
  retryGroupSetup?: (conv: Conversation) => Promise<void>;
  dismissGroupFailure?: (conv: Conversation) => Promise<void>;
  choose: (conv: Conversation, mode: 'project' | 'worktree') => void;
}

export interface WorktreePillDeps {
  worktrees: WorktreePillController;
  popover: {
    openMenu: (opts: {
      anchor: HTMLElement;
      align?: 'left' | 'right';
      preferAbove?: boolean;
      className?: string;
      items: PopoverMenuItem[];
    }) => unknown;
  };
  dialog: ReturnType<typeof createWorktreeDialog>;
  getProject?: (conv: Conversation) => Project | null;
  toast?: (message: string, options?: ToastOptions) => void;
}

/** Longer lists are summarised so the dialog stays usable. */
const MAX_LISTED_IGNORED = 100;

export function createWorktreePill({ worktrees, popover, dialog, getProject, toast = () => {} }: WorktreePillDeps) {
  const pill = createUiButton({ variant: 'custom', className: 'composer-pill pill-worktree' });
  pill.setAttribute('aria-haspopup', 'menu');
  pill.hidden = true;
  const label = document.createElement('span');
  label.className = 'pill-label';
  pill.append(
    createIcon('git-branch', { size: 14, className: 'pill-icon' }),
    label,
    createIcon('chevron-down', { size: 13, className: 'pill-chevron' }),
  );

  let conv: Conversation | null = null;
  let working = false;
  let lastKey = '';

  function originLabel(current: Conversation): string {
    return current.projectId ? 'Folder proyek' : 'Folder ini';
  }

  function describe(current: Conversation): { text: string; tone: string; title: string } {
    if (current.worktreeGroupFailure) {
      return {
        text: 'Grup worktree gagal',
        tone: 'warning',
        title: `Pembuatan grup worktree gagal di ${current.worktreeGroupFailure.failedFolderName}: ${current.worktreeGroupFailure.error}`,
      };
    }
    const groupMembers = worktreeGroupMembersFor(current, getProject?.(current) ?? null);
    if (current.worktree && groupMembers.length > 1) {
      const mapping = groupMembers.map(m => `${m.name} -> ${m.worktreePath}`).join('\n');
      const missing = current.worktreeMissingMembers ?? [];
      if (current.worktreeMissing) {
        return {
          text: missing.length > 0 ? `Worktree hilang (${missing.length}/${groupMembers.length})` : 'Worktree hilang',
          tone: 'warning',
          title: `Sebagian worktree tidak ditemukan.\n${mapping}`,
        };
      }
      return {
        text: `Worktree · ${groupMembers.length} repo`,
        tone: 'worktree',
        title: mapping,
      };
    }
    if (current.worktree) {
      const base = current.worktree.base.slice(0, 7);
      return current.worktreeMissing
        ? current.worktreeSnapshot
          ? {
            text: 'Worktree hilang · snapshot', tone: 'warning',
            title: `Folder worktree tidak ditemukan: ${current.worktree.path}. Snapshot perubahan tersimpan dan dapat dipulihkan.`,
          }
          : { text: 'Worktree hilang', tone: 'warning', title: `Folder worktree tidak ditemukan: ${current.worktree.path}` }
        : { text: `Worktree · ${base}`, tone: 'worktree', title: current.worktree.path };
    }
    if (current.workdirMode === 'worktree' && !current.messages.length) {
      return { text: 'Worktree baru', tone: 'worktree', title: `Dibuat dari commit ${current.gitBase?.label ?? ''} saat pesan pertama dikirim.` };
    }
    return { text: originLabel(current), tone: 'local', title: 'Chat bekerja langsung di folder asal.' };
  }

  async function act(task: () => Promise<void>, failure: string): Promise<void> {
    if (working) return;
    working = true;
    render(true);
    try { await task(); }
    catch (error) {
      const message = error instanceof Error ? error.message : '';
      toast(`${failure} ${message}`.trim(), { tone: 'error' });
    }
    finally {
      working = false;
      render(true);
    }
  }

  /** Ongoing chat: confirm, then move it into a new worktree. */
  function confirmMove(current: Conversation): void {
    if (worktrees.busy(current)) {
      toast('Tunggu tugas dan subtugas latar belakang chat ini selesai sebelum pindah ke worktree.', { tone: 'error' });
      return;
    }
    dialog.open({
      title: 'Pindahkan chat ke worktree baru?',
      body: [
        `StasiunAI membuat salinan kerja terpisah dari commit ${current.gitBase?.label ?? 'terakhir'}. `
          + 'Giliran berikutnya berjalan di sana tanpa mengubah folder asal.',
        'Perubahan yang belum masuk commit tetap berada di folder asal, kecuali kamu memilih untuk membawanya.',
        'Claude Code mencatat sesi per folder, jadi giliran Claude berikutnya memulai sesi baru dengan ringkasan chat ini. '
          + 'Codex dan Antigravity tetap melanjutkan sesinya.',
      ],
      checkbox: {
        label: 'Bawa perubahan lokal yang belum di-commit',
        checked: Boolean(worktrees.carriesByDefault?.(current)),
      },
      confirmLabel: 'Pindahkan',
      onConfirm: async checked => {
        const result = (await worktrees.moveToWorktree(current, { carryChanges: Boolean(checked) })) || undefined;
        const note = result?.dirty && !result?.carried ? ' Perubahan yang belum di-commit tetap di folder asal.'
          : result?.carried ? ' Perubahan lokal yang belum di-commit ikut dibawa ke worktree.' : '';
        toast(`Chat sekarang bekerja di worktree.${note}`, { tone: 'success' });
      },
    });
  }

  /** Check what blocks removal, then confirm. */
  async function confirmRemove(current: Conversation): Promise<void> {
    const reasons = await worktrees.blocks(current);
    const path = current.worktree?.path ?? '';
    if (reasons.length) {
      dialog.open({
        title: 'Worktree belum bisa dihapus',
        body: [`Selesaikan hal berikut di ${path} terlebih dahulu:`],
        reasons,
      });
      return;
    }
    const ignored = await worktrees.ignoredFiles?.(current) ?? [];
    const hidden = ignored.length - MAX_LISTED_IGNORED;
    dialog.open({
      title: 'Hapus worktree?',
      body: [
        `Folder ${path} akan dihapus. Chat kembali bekerja di folder asal.`,
        ...(current.messages.length
          ? ['Giliran Claude Code berikutnya memulai sesi baru dengan ringkasan chat ini.'] : []),
        ...(ignored.length ? [t('worktree.ignoredWarning', { count: ignored.length })] : []),
      ],
      ...(ignored.length ? {
        reasons: [
          ...ignored.slice(0, MAX_LISTED_IGNORED),
          ...(hidden > 0 ? [t('worktree.ignoredMore', { count: hidden })] : []),
        ],
      } : {}),
      confirmLabel: ignored.length ? t('worktree.ignoredConfirm') : 'Hapus worktree',
      danger: true,
      onConfirm: async () => {
        const blocked = await worktrees.remove(current, { acceptedIgnored: ignored });
        if (blocked.length) throw new Error(`Worktree belum bisa dihapus: ${blocked.join(' ')}`);
        toast('Worktree dihapus.', { tone: 'success' });
      },
    });
  }

  /**
   * "Pakai folder asal": ask how to handle queued tasks still bound to the missing worktree
   * before detaching it, so no task silently runs with the old folder.
   */
  async function recoverOrigin(current: Conversation): Promise<void> {
    const queued = worktrees.queuedInWorktree?.(current) ?? [];
    const snapshot = Boolean(current.worktreeSnapshot);
    if (!queued.length && !snapshot) {
      await worktrees.recover(current, 'project');
      return;
    }
    const count = queued.length;
    const label = count === 1 ? '1 tugas' : `${count} tugas`;
    const origin = worktrees.originPath?.(current) ?? current.worktree?.repo ?? current.cwd ?? '~';
    const body = [`Folder ${current.worktree?.path ?? 'worktree'} tidak ditemukan.`];
    if (snapshot) {
      body.push('Perubahan terakhir tersimpan sebagai snapshot. Melanjutkan ke folder asal akan membuang snapshot tersebut.');
    }
    if (queued.length) {
      body.push(`Ada ${label} di chat ini yang masih mengantre untuk folder worktree lama. `
        + `Pindahkan ke ${origin} atau batalkan tugas tersebut sebelum chat kembali ke folder asal.`);
      body.push('Pesan yang dibatalkan tidak dijalankan dan tidak dapat dikembalikan.');
    }
    dialog.open({
      title: 'Folder worktree hilang',
      body,
      confirmLabel: queued.length ? `Pindahkan ${label} ke folder asal` : 'Pakai folder asal',
      ...(queued.length ? { secondaryLabel: `Batalkan ${label}`, secondaryDanger: true } : {}),
      onConfirm: async () => {
        await worktrees.recover(current, 'project', queued.length ? { queued: 'move' } : undefined);
        toast(queued.length ? `${label} dipindahkan ke folder asal.` : 'Chat kembali ke folder asal.', { tone: 'success' });
      },
      ...(queued.length ? {
        onSecondary: async () => {
          await worktrees.recover(current, 'project', { queued: 'cancel' });
          toast(`${label} dibatalkan. Chat kembali ke folder asal.`, { tone: 'success' });
        },
      } : {}),
    });
  }

  function menuItems(current: Conversation): PopoverMenuItem[] {
    const draft = !current.messages.length;
    const origin = current.worktree?.repo ?? current.cwd ?? '~';
    if (current.worktreeGroupFailure) {
      const failure = current.worktreeGroupFailure;
      return [
        { sectionLabel: `Grup worktree gagal (${failure.failedFolderName})` },
        {
          label: 'Lanjutkan pembuatan grup worktree', icon: 'refresh',
          description: 'Gunakan ulang folder yang tersisa dan lengkapi yang belum selesai',
          onSelect: () => void act(async () => {
            await worktrees.retryGroupSetup?.(current);
            toast('Grup worktree berhasil dilengkapi.', { tone: 'success' });
          }, 'Gagal melanjutkan pembuatan grup worktree.'),
        },
        {
          label: `Abaikan & pakai ${originLabel(current).toLowerCase()}`, icon: 'folder',
          description: formatCwdLabel(origin),
          onSelect: () => void act(async () => {
            await worktrees.dismissGroupFailure?.(current);
            toast('Chat kembali ke folder proyek.', { tone: 'success' });
          }, 'Gagal mengabaikan kegagalan grup worktree.'),
        },
      ];
    }
    const project = getProject?.(current) ?? null;
    const groupMembers = worktreeGroupMembersFor(current, project);
    if (current.worktree?.path && current.worktreeMissing) {
      const missingMembers = current.worktreeMissingMembers ?? [];
      if (groupMembers.length > 1 && missingMembers.length > 0 && worktrees.recoverMember) {
        return [
          { sectionLabel: 'Sebagian worktree tidak ditemukan' },
          ...missingMembers.map(member => ({
            label: `Pulihkan ${member.name}`,
            icon: 'refresh',
            description: member.hasSnapshot
              ? 'Pulihkan perubahan dari snapshot tanpa menimpa repo lain'
              : `Dari commit ${member.baseHead.slice(0, 7)} tanpa menimpa repo lain`,
            onSelect: () => void act(async () => {
              await worktrees.recoverMember?.(current, member.worktreePath);
              toast(`Worktree ${member.name} dipulihkan.`, { tone: 'success' });
            }, `Gagal memulihkan worktree ${member.name}.`),
          })),
          ...(missingMembers.length > 1 ? [{
            label: 'Pulihkan semua yang hilang', icon: 'refresh',
            description: 'Hanya memulihkan anggota yang hilang',
            onSelect: () => void act(() => worktrees.recover(current, 'recreate'), 'Gagal memulihkan grup worktree.'),
          }] : []),
          {
            label: `Pakai ${originLabel(current).toLowerCase()}`, icon: 'folder',
            description: formatCwdLabel(origin),
            onSelect: () => void act(() => recoverOrigin(current), 'Gagal beralih ke folder asal.'),
          },
        ];
      }
      return [
        { sectionLabel: 'Folder worktree tidak ditemukan' },
        {
          label: 'Buat ulang worktree', icon: 'refresh',
          description: current.worktreeSnapshot
            ? 'Pulihkan perubahan dari snapshot'
            : `Dari commit ${current.worktree.base.slice(0, 7)}`,
          onSelect: () => void act(() => worktrees.recover(current, 'recreate'), 'Gagal membuat ulang worktree.'),
        },
        {
          label: `Pakai ${originLabel(current).toLowerCase()}`, icon: 'folder',
          description: formatCwdLabel(origin),
          onSelect: () => void act(() => recoverOrigin(current), 'Gagal beralih ke folder asal.'),
        },
      ];
    }
    const projectFolders = project?.folders ?? [];
    const selectedScope = project && projectFolders.length > 0
      ? resolveFolderScope(
        { id: project.id, name: project.name, path: project.path, internalPath: project.internalPath ?? undefined },
        projectFolders,
        current.selectedFolderIds,
      )
      : null;
    const selectedFolders = selectedScope
      ? projectFolders.filter(folder => selectedScope.selectedIds.includes(folder.id)).map(folder => ({
        ...folder,
        isGit: current.worktreeGitPaths?.includes(folder.path)
          ?? (current.gitBase && folder.path === current.cwd ? true : undefined),
      }))
      : [];
    const exclusion = selectedFolders.length > 0
      ? explainWorktreeNonGitExclusions(selectedFolders)
      : null;
    const inWorktree = Boolean(current.worktree) || (draft && current.workdirMode === 'worktree');
    const items: PopoverMenuItem[] = [
      { sectionLabel: 'Folder kerja chat' },
      {
        label: originLabel(current), icon: 'folder', role: 'menuitemradio', checked: !inWorktree,
        description: formatCwdLabel(origin),
        onSelect: () => {
          if (current.worktree) void act(() => confirmRemove(current), 'Gagal memeriksa worktree.');
          else worktrees.choose(current, 'project');
        },
      },
      {
        label: 'Worktree terpisah', icon: 'git-branch', role: 'menuitemradio', checked: inWorktree,
        disabled: Boolean(exclusion && !exclusion.hasGit),
        description: current.worktree ? formatCwdLabel(current.worktree.path)
          : exclusion?.message ? exclusion.message
          : `Salinan baru dari commit ${current.gitBase?.label ?? ''}`.trim(),
        onSelect: () => {
          if (current.worktree) return;
          if (draft) worktrees.choose(current, 'worktree');
          else confirmMove(current);
        },
      },
    ];
    if (current.worktree && groupMembers.length > 1) {
      items.push(
        { separator: true },
        { sectionLabel: 'Pemetaan grup worktree' },
        ...groupMembers.map(member => ({
          label: member.name,
          icon: 'git-branch',
          disabled: true,
          description: member.worktreePath,
          onSelect: () => {},
        })),
      );
    }
    if (current.worktree) {
      items.push({ separator: true }, {
        label: 'Hapus worktree', icon: 'trash', danger: true,
        description: 'Kembali ke folder asal',
        onSelect: () => void act(() => confirmRemove(current), 'Gagal memeriksa worktree.'),
      });
    }
    return items;
  }

  pill.addEventListener('click', () => {
    if (!conv || pill.disabled) return;
    popover.openMenu({
      anchor: pill, align: 'left', preferAbove: true, className: 'popover-worktree', items: menuItems(conv),
    });
  });

  function render(force = false): void {
    if (!conv) return;
    const current = conv;
    const project = getProject?.(current) ?? null;
    const isEmptyProject = Boolean(project && !project.path && !(project.folders?.length));
    const visible = !isEmptyProject && Boolean(current.worktree || current.gitBase || current.worktreeGroupFailure);
    const info = describe(current);
    const key = JSON.stringify([current.id, visible, info, current.running, working, current.loaded]);
    if (!force && key === lastKey) return;
    lastKey = key;
    pill.hidden = !visible;
    label.textContent = info.text;
    pill.title = info.title;
    pill.dataset.tone = info.tone;
    pill.setAttribute('aria-label', `Folder kerja: ${info.text}`);
    pill.disabled = working || current.running || !current.loaded;
  }

  return {
    el: pill,
    render(next: Conversation): void {
      conv = next;
      render();
    },
  };
}
