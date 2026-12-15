// Memory page: list, search, edit and delete memories (global and the active project's).

import { bindLightDismiss } from './dialog-lifecycle.js';
import { createIcon } from './icons.js';
import { MEMORY_TYPES } from '../core/memory/format.js';

const TYPE_LABELS = { user: 'Pengguna', feedback: 'Arahan', project: 'Proyek', reference: 'Rujukan' };

/**
 * @param {HTMLElement} mountPoint
 * @param {{
 *   getScopes: () => ({ global: any, project: (id: string) => any }) | null,
 *   getProject: () => ({ id: string, name: string } | null),
 *   onChanged: (scope: 'global'|'project') => void,
 *   onToast: (message: string, options?: object) => void,
 * }} handlers
 */
export function createMemoryDialog(mountPoint, handlers) {
  const dialog = document.createElement('dialog');
  dialog.className = 'stasiun-dialog memory-dialog';
  dialog.setAttribute('aria-label', 'Memori');

  const head = document.createElement('div');
  head.className = 'memory-head';
  const title = document.createElement('h2');
  title.textContent = 'Memori';
  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'composer-icon-btn';
  closeBtn.setAttribute('aria-label', 'Tutup');
  closeBtn.append(createIcon('x', { size: 16 }));
  head.append(title, closeBtn);

  const search = document.createElement('input');
  search.type = 'search';
  search.className = 'memory-search';
  search.placeholder = 'Cari memori…';
  search.setAttribute('aria-label', 'Cari memori');

  const note = document.createElement('p');
  note.className = 'memory-note';
  note.textContent = 'Memori global dibagikan ke Claude, Codex, dan Antigravity. Memori proyek hanya dikirim di awal sesi baru proyek itu.';

  const list = document.createElement('ul');
  list.className = 'memory-list';
  dialog.append(head, search, note, list);
  mountPoint.appendChild(dialog);

  let seq = 0;

  function stores() {
    const scopes = handlers.getScopes();
    if (!scopes) return [];
    const project = handlers.getProject();
    return [
      { scope: 'global', label: 'Global', store: scopes.global },
      ...(project ? [{ scope: 'project', label: `Proyek · ${project.name}`, store: scopes.project(project.id) }] : []),
    ];
  }

  function row(entry, memory) {
    const li = document.createElement('li');
    li.className = 'memory-item';
    const details = document.createElement('details');
    const sum = document.createElement('summary');
    const name = document.createElement('strong');
    name.textContent = memory.name;
    const badge = document.createElement('span');
    badge.className = 'memory-badge';
    badge.textContent = `${entry.label} · ${TYPE_LABELS[memory.type] ?? memory.type}`;
    const desc = document.createElement('span');
    desc.className = 'memory-desc';
    desc.textContent = memory.description;
    sum.append(name, badge, desc);

    const form = document.createElement('div');
    form.className = 'memory-form';
    const descInput = document.createElement('input');
    descInput.value = memory.description;
    descInput.setAttribute('aria-label', 'Deskripsi');
    const typeSelect = document.createElement('select');
    typeSelect.setAttribute('aria-label', 'Jenis');
    for (const type of MEMORY_TYPES) {
      const option = document.createElement('option');
      option.value = type;
      option.textContent = TYPE_LABELS[type];
      typeSelect.append(option);
    }
    typeSelect.value = memory.type;
    const bodyInput = document.createElement('textarea');
    bodyInput.rows = 4;
    bodyInput.value = memory.body;
    bodyInput.setAttribute('aria-label', 'Isi');
    const actions = document.createElement('div');
    actions.className = 'memory-actions';
    const save = document.createElement('button');
    save.type = 'button';
    save.className = 'btn-primary';
    save.textContent = 'Simpan';
    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'btn-retry';
    del.textContent = 'Hapus';
    actions.append(save, del);
    form.append(descInput, typeSelect, bodyInput, actions);
    details.append(sum, form);
    li.append(details);

    save.addEventListener('click', async () => {
      try {
        const result = await entry.store.put({ ...memory, description: descInput.value, type: typeSelect.value, body: bodyInput.value });
        handlers.onChanged(entry.scope);
        handlers.onToast('Memori disimpan.', { actionLabel: 'Urungkan', onAction: async () => { await entry.store.undo(result); handlers.onChanged(entry.scope); void render(); } });
        void render();
      } catch (error) {
        handlers.onToast(error?.message || 'Gagal menyimpan memori.');
      }
    });
    del.addEventListener('click', async () => {
      const result = await entry.store.remove(memory.name);
      handlers.onChanged(entry.scope);
      handlers.onToast(`Memori "${memory.name}" dihapus.`, { actionLabel: 'Urungkan', onAction: async () => { await entry.store.undo(result); handlers.onChanged(entry.scope); void render(); } });
      void render();
    });
    return li;
  }

  async function render() {
    const mine = ++seq;
    const query = search.value.trim();
    const sections = await Promise.all(stores().map(async entry => ({ entry, items: await entry.store.search(query) })));
    if (mine !== seq) return;
    const rows = sections.flatMap(({ entry, items }) => items.map(memory => row(entry, memory)));
    if (!rows.length) {
      const empty = document.createElement('li');
      empty.className = 'memory-empty';
      empty.textContent = query ? 'Tidak ada memori yang cocok.' : 'Belum ada memori. Pakai tombol "Ingat ini" di pesan, atau biarkan app mengekstraknya.';
      rows.push(empty);
    }
    list.replaceChildren(...rows);
  }

  let timer = null;
  search.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(() => void render(), 150); });
  const close = () => { if (dialog.open) dialog.close(); };
  closeBtn.addEventListener('click', close);
  bindLightDismiss(dialog, close);

  return {
    open() {
      search.value = '';
      void render();
      if (!dialog.open) dialog.showModal();
      search.focus();
    },
    close,
    refresh: () => (dialog.open ? render() : undefined),
  };
}
