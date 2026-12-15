// Memori tab: pending approvals, then Session / Project / Global memories with edit, delete
// (undoable), promote, "Terapkan sekarang" and the estimated token cost of a new session.

import { createMemoryCard, smallButton } from './memory-card.js';
import { LEGACY_FILES } from '../core/memory/sync.js';

/** @typedef {import('./memory-card.js').MemoryItem} MemoryItem */

/**
 * @param {HTMLElement} container
 * @param {{
 *   memory: ReturnType<typeof import('./memory-services.js').createMemoryServices>,
 *   toast: (message: string, options?: object) => void,
 *   onCountChange?: (count: number) => void,
 *   getHome?: () => string,
 * }} deps
 */
export function createMemoryTab(container, { memory, toast, onCountChange = () => {}, getHome = () => '~' }) {
  container.className = 'panel-tab-view panel-memory';
  const body = document.createElement('div');
  body.className = 'panel-memory-body';
  container.replaceChildren(body);

  /** @type {any} */
  let conv = null;
  let visible = false;
  let seq = 0;

  const fail = error => toast(error?.message || 'Memori gagal diproses.');

  /** Load everything the tab shows; null when storage is not ready. */
  async function load() {
    const parts = memory.services();
    if (!parts) return null;
    const { scopes } = parts;
    const session = conv?.persisted
      ? (await scopes.session(conv.id).list()).map(row => ({
        key: `session:${row.id}`, scope: 'session', id: row.id, text: row.text, origin: row.origin,
        source: conv.title || '', createdAt: row.createdAt, pending: row.status === 'pending',
        suggestedScope: row.suggestedScope,
      }))
      : [];
    const fromFiles = (scope, list) => list.map(m => ({
      key: `${scope}:${m.name}`, scope, name: m.name, text: m.description, origin: m.origin,
      source: m.source, createdAt: m.created, pending: m.status === 'pending',
    }));
    const project = conv?.projectId ? fromFiles('project', await scopes.project(conv.projectId).list()) : null;
    const global = fromFiles('global', await scopes.global.list());
    const tokens = await memory.estimate(conv);
    return { session, project, global, tokens };
  }

  function section(title, count, caption) {
    const el = document.createElement('section');
    el.className = 'memory-section';
    const head = document.createElement('h3');
    head.className = 'memory-section-title';
    const label = document.createElement('span');
    label.className = 'memory-section-label';
    label.textContent = title;
    const badge = document.createElement('span');
    badge.className = 'memory-section-count';
    badge.textContent = String(count);
    badge.setAttribute('aria-label', `${count} memori`);
    head.append(label, badge);
    el.append(head);
    if (caption) {
      const note = document.createElement('p');
      note.className = 'memory-section-caption';
      note.textContent = caption;
      el.append(note);
    }
    return el;
  }

  function list(items, emptyText) {
    if (!items.length) {
      const empty = document.createElement('p');
      empty.className = 'memory-empty';
      empty.textContent = emptyText;
      return empty;
    }
    const ul = document.createElement('ul');
    ul.className = 'memory-list';
    ul.setAttribute('role', 'list');
    const cardActions = {
      canPromoteProject: Boolean(conv?.projectId),
      onApprove, onDismiss, onSave, onRemove, onPromote,
    };
    for (const item of items) ul.appendChild(createMemoryCard(item, cardActions));
    return ul;
  }

  function addForm() {
    const form = document.createElement('form');
    form.className = 'memory-add';
    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'memory-add-input';
    input.placeholder = 'Tambah memori untuk sesi ini…';
    input.setAttribute('aria-label', 'Tambah memori sesi');
    input.maxLength = 500;
    const submit = document.createElement('button');
    submit.type = 'submit';
    submit.className = 'panel-btn-ghost';
    submit.textContent = 'Tambah';
    form.append(input, submit);
    form.addEventListener('submit', async event => {
      event.preventDefault();
      const text = input.value.trim();
      if (!text) return;
      try {
        const result = await memory.services().scopes.session(conv.id).add(text);
        input.value = '';
        toast(result.action === 'unchanged' ? 'Sudah ada di memori sesi.' : 'Memori sesi ditambahkan.');
        await refresh();
      } catch (error) { fail(error); }
    });
    return form;
  }

  function legacyCleanup() {
    const wrap = document.createElement('div');
    wrap.className = 'memory-legacy';
    const open = smallButton('Bersihkan blok lama di file agen', 'Bersihkan blok lama di file agen', () => {
      open.hidden = true;
      box.hidden = false;
      confirm.focus();
    });
    const box = document.createElement('div');
    box.className = 'memory-confirm';
    box.setAttribute('role', 'group');
    box.setAttribute('aria-label', 'Konfirmasi pembersihan');
    box.hidden = true;
    const desc = document.createElement('p');
    desc.textContent = 'Blok StasiunAI (di antara penanda stasiunai:begin/end) akan dihapus dari file ini. Teks lain tidak disentuh:';
    const files = document.createElement('ul');
    for (const rel of LEGACY_FILES) {
      const li = document.createElement('li');
      li.textContent = `${getHome()}/${rel}`;
      files.appendChild(li);
    }
    const cancel = smallButton('Batal', 'Batal membersihkan', () => { box.hidden = true; open.hidden = false; open.focus(); });
    const confirm = smallButton('Bersihkan', 'Bersihkan blok lama sekarang', async () => {
      try {
        const results = await memory.cleanLegacy();
        const removed = results.filter(r => r.status === 'removed').length;
        const corrupt = results.filter(r => r.status === 'corrupt').length;
        toast(removed ? `Blok lama dihapus dari ${removed} file.` : 'Tidak ada blok lama yang perlu dihapus.');
        if (corrupt) toast(`${corrupt} file punya penanda rusak dan tidak diubah.`);
      } catch (error) { fail(error); }
      box.hidden = true;
      open.hidden = false;
    }, 'is-danger');
    box.append(desc, files, confirm, cancel);
    wrap.append(open, box);
    return wrap;
  }

  async function render() {
    const mine = ++seq;
    let data;
    try { data = await load(); } catch (error) { data = { error }; }
    if (mine !== seq) return;
    if (!data || data.error) {
      const empty = document.createElement('div');
      empty.className = 'panel-empty';
      empty.textContent = data?.error ? 'Memori gagal dimuat.' : 'Memori tersedia setelah penyimpanan siap.';
      body.replaceChildren(empty);
      onCountChange(0);
      return;
    }
    const all = [...data.session, ...(data.project ?? []), ...data.global];
    const pending = all.filter(item => item.pending);
    const active = scope => all.filter(item => item.scope === scope && !item.pending);
    const frag = document.createDocumentFragment();

    if (pending.length) {
      const pend = section('Menunggu persetujuanmu', pending.length, 'Belum dikirim ke agen sampai kamu setujui.');
      pend.classList.add('is-pending');
      pend.append(list(pending, ''));
      frag.append(pend);
    }
    const sessionEl = section('Sesi ini', active('session').length);
    sessionEl.append(list(active('session'), conv?.persisted ? 'Belum ada memori untuk sesi ini.' : 'Mulai percakapan untuk menambah memori sesi.'));
    if (conv?.persisted) sessionEl.append(addForm());
    frag.append(sessionEl);
    if (data.project) {
      const projectEl = section('Proyek', active('project').length);
      projectEl.append(list(active('project'), 'Belum ada memori proyek.'));
      frag.append(projectEl);
    }
    const globalEl = section('Global', active('global').length, 'Berlaku di semua percakapan');
    globalEl.append(list(active('global'), 'Belum ada memori global.'), legacyCleanup());
    frag.append(globalEl);

    const footer = document.createElement('div');
    footer.className = 'memory-footer';
    const tokens = document.createElement('p');
    tokens.className = 'memory-tokens';
    tokens.textContent = `Dikirim ke agen tiap sesi baru: ~${data.tokens} token (perkiraan)`;
    footer.append(tokens);
    if (conv?.persisted) footer.append(smallButton('Terapkan sekarang', 'Terapkan perubahan memori ke sesi yang berjalan', onApplyNow));
    frag.append(footer);

    body.replaceChildren(frag);
    onCountChange(all.length);
  }

  async function refresh() {
    if (visible) await render();
    else {
      try {
        const data = await load();
        if (data) onCountChange(data.session.length + (data.project?.length ?? 0) + data.global.length);
      } catch { /* count stays as it was */ }
    }
  }

  const storeFor = item => {
    const { scopes } = memory.services();
    if (item.scope === 'session') return scopes.session(conv.id);
    return item.scope === 'project' ? scopes.project(conv.projectId) : scopes.global;
  };

  async function onApprove(item) {
    try {
      if (item.scope === 'session') await storeFor(item).approve(item.id);
      else {
        const store = storeFor(item);
        const current = await store.get(item.name);
        if (current) await store.put({ ...current, status: undefined });
      }
      toast('Memori disetujui.');
    } catch (error) { fail(error); }
    await refresh();
  }

  async function onDismiss(item) {
    try {
      if (item.scope === 'session') await storeFor(item).dismiss(item.id);
      else await storeFor(item).remove(item.name);
      toast('Memori diabaikan.');
    } catch (error) { fail(error); }
    await refresh();
  }

  async function onSave(item, text) {
    try {
      if (item.scope === 'session') await storeFor(item).edit(item.id, text);
      else {
        const store = storeFor(item);
        const current = await store.get(item.name);
        if (!current) throw new Error('Memori tidak ditemukan.');
        await store.put({ ...current, description: text.slice(0, 140), body: text });
      }
      toast('Memori disimpan. Berlaku di sesi berikutnya.');
      await refresh();
      return true;
    } catch (error) { fail(error); return false; }
  }

  async function onRemove(item) {
    try {
      const store = storeFor(item);
      const result = item.scope === 'session' ? await store.remove(item.id) : await store.remove(item.name);
      await refresh();
      toast('Memori dihapus.', {
        actionLabel: 'Urungkan',
        onAction: async () => {
          try {
            if (item.scope === 'session') { if (result.previous) await store.restore(item.id, result.previous); }
            else await store.undo(result);
          } catch (error) { fail(error); }
          await refresh();
        },
      });
    } catch (error) { fail(error); }
  }

  async function onPromote(item, target) {
    try {
      const ref = item.scope === 'session'
        ? { scope: 'session', id: item.id, conversationId: conv.id, source: conv.title || '' }
        : { scope: 'project', name: item.name, projectId: conv.projectId };
      const result = await memory.services().scopes.promote(ref, target, { projectId: conv?.projectId });
      const where = target === 'global' ? 'global' : 'proyek';
      toast(result.action === 'unchanged' || result.action === 'updated'
        ? `Sudah ada di memori ${where}; digabung.` : `Dipindah ke memori ${where}. Berlaku di sesi berikutnya.`);
    } catch (error) { fail(error); }
    await refresh();
  }

  async function onApplyNow() {
    try {
      const result = await memory.applyNow(conv);
      toast(result.applied ? 'Perubahan memori dikirim bersama pesanmu berikutnya.'
        : result.reason === 'no-session' ? 'Memori sudah ikut di pesan pertama sesi baru.'
          : 'Tidak ada perubahan memori untuk diterapkan.');
    } catch (error) { fail(error); }
  }

  return {
    /** @param {any} next */
    setConversation(next) {
      const changed = next?.id !== conv?.id || next?.projectId !== conv?.projectId || next?.persisted !== conv?.persisted;
      conv = next;
      if (changed) void refresh();
    },
    onShow() { visible = true; void render(); },
    onHide() { visible = false; },
    refresh,
  };
}
