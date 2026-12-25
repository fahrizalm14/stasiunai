// Composer pill next to the folder pill: shows whether the chat works in its own folder or in a
// separate Git worktree, and opens a menu to switch, remove, or recover it. Works for new and ongoing chats.

import { createIcon } from './icons.js';
import { formatCwdLabel } from './time.js';

/** @typedef {import('./state.js').Conversation} Conversation */

/**
 * @param {{
 *   worktrees: ReturnType<typeof import('./worktrees.js').createWorktrees>,
 *   popover: { openMenu: (opts: any) => any },
 *   dialog: ReturnType<typeof import('./worktree-dialog.js').createWorktreeDialog>,
 *   toast?: (message: string, options?: object) => void,
 * }} deps
 */
export function createWorktreePill({ worktrees, popover, dialog, toast = () => {} }) {
  const pill = document.createElement('button');
  pill.type = 'button';
  pill.className = 'composer-pill pill-worktree';
  pill.setAttribute('aria-haspopup', 'menu');
  pill.hidden = true;
  const label = document.createElement('span');
  label.className = 'pill-label';
  pill.append(
    createIcon('git-branch', { size: 14, className: 'pill-icon' }),
    label,
    createIcon('chevron-down', { size: 13, className: 'pill-chevron' }),
  );

  /** @type {Conversation | null} */
  let conv = null;
  let working = false;
  let lastKey = '';

  /** @param {Conversation} current */
  function originLabel(current) {
    return current.projectId ? 'Folder proyek' : 'Folder ini';
  }

  /** @param {Conversation} current */
  function describe(current) {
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

  /** @param {() => Promise<void>} task @param {string} failure */
  async function act(task, failure) {
    if (working) return;
    working = true;
    render(true);
    try { await task(); }
    catch (error) { toast(`${failure} ${error?.message ?? ''}`.trim(), { tone: 'error' }); }
    finally {
      working = false;
      render(true);
    }
  }

  /** Ongoing chat: confirm, then move it into a new worktree. @param {Conversation} current */
  function confirmMove(current) {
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
        const result = await worktrees.moveToWorktree(current, { carryChanges: Boolean(checked) });
        const note = result?.dirty && !result?.carried ? ' Perubahan yang belum di-commit tetap di folder asal.'
          : result?.carried ? ' Perubahan lokal yang belum di-commit ikut dibawa ke worktree.' : '';
        toast(`Chat sekarang bekerja di worktree.${note}`, { tone: 'success' });
      },
    });
  }

  /** Check what blocks removal, then confirm. @param {Conversation} current */
  async function confirmRemove(current) {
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
    dialog.open({
      title: 'Hapus worktree?',
      body: [
        `Folder ${path} akan dihapus. Chat kembali bekerja di folder asal.`,
        ...(current.messages.length
          ? ['Giliran Claude Code berikutnya memulai sesi baru dengan ringkasan chat ini.'] : []),
      ],
      confirmLabel: 'Hapus worktree',
      danger: true,
      onConfirm: async () => {
        const blocked = await worktrees.remove(current);
        if (blocked.length) throw new Error(`Worktree belum bisa dihapus: ${blocked.join(' ')}`);
        toast('Worktree dihapus.', { tone: 'success' });
      },
    });
  }

  /**
   * "Pakai folder asal": ask how to handle queued tasks still bound to the missing worktree
   * before detaching it, so no task silently runs with the old folder. @param {Conversation} current
   */
  async function recoverOrigin(current) {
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
        await worktrees.recover(current, 'project', ...(queued.length ? [{ queued: /** @type {'move'} */ ('move') }] : []));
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

  /** @param {Conversation} current */
  function menuItems(current) {
    const draft = !current.messages.length;
    const origin = current.worktree?.repo ?? current.cwd ?? '~';
    if (current.worktree?.path && current.worktreeMissing) {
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
    const inWorktree = Boolean(current.worktree) || (draft && current.workdirMode === 'worktree');
    /** @type {any[]} */
    const items = [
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
        description: current.worktree ? formatCwdLabel(current.worktree.path)
          : `Salinan baru dari commit ${current.gitBase?.label ?? ''}`.trim(),
        onSelect: () => {
          if (current.worktree) return;
          if (draft) worktrees.choose(current, 'worktree');
          else confirmMove(current);
        },
      },
    ];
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

  /** @param {boolean} [force] */
  function render(force = false) {
    if (!conv) return;
    const current = conv;
    const visible = Boolean(current.worktree || current.gitBase);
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
    /** @param {Conversation} next */
    render(next) {
      conv = next;
      render();
    },
  };
}
