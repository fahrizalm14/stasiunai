import { panelLabel } from './panel-language.js';
import { t } from '../core/i18n/index.js';
// Memori tab: pending approvals, then Session / Project / Global memories with edit, delete
// (undoable), promote, "Terapkan sekarang" and the estimated token cost of a new session.

import { createMemoryCard, smallButton } from './memory-card.js';
import type { MemoryItem } from './memory-card.js';
import type { createMemoryServices } from './memory-services.js';
import type { MemoryConversation } from '../core/memory/chat-actions.js';
import type { Memory } from '../core/memory/format.js';
import type { SessionMemoryRow } from '../core/store/session-memories.js';
import { createIcon } from './icons.js';
import { LEGACY_FILES } from '../core/memory/sync.js';

export interface MemoryTabConversation extends MemoryConversation {
  title?: string;
  persisted?: boolean;
}

export interface MemoryTabDeps {
  memory: ReturnType<typeof createMemoryServices>;
  toast: (message: string, options?: object) => void;
  onCountChange?: (count: number) => void;
  getHome?: () => string;
}

export function createMemoryTab(container: HTMLElement, { memory, toast, onCountChange = () => {}, getHome = () => '~' }: MemoryTabDeps) {
  container.className = 'panel-tab-view panel-memory';
  const toolbar = document.createElement('div');
  toolbar.className = 'panel-toolbar';
  const toolbarTitle = document.createElement('span');
  toolbarTitle.className = 'panel-toolbar-title';
  panelLabel(toolbarTitle, 'textContent', 'memory.title');
  const toolbarActions = document.createElement('div');
  toolbarActions.className = 'panel-toolbar-actions';
  const refreshBtn = document.createElement('button');
  refreshBtn.type = 'button';
  refreshBtn.className = 'panel-icon-btn';
  refreshBtn.title = 'Segarkan memori';
  refreshBtn.setAttribute('aria-label', 'Segarkan memori');
  refreshBtn.append(createIcon('refresh', { size: 14 }));
  refreshBtn.addEventListener('click', () => { void (visible ? render() : refresh()); });
  toolbarActions.append(refreshBtn);
  toolbar.append(toolbarTitle, toolbarActions);
  const body = document.createElement('div');
  body.className = 'panel-memory-body';
  container.replaceChildren(toolbar, body);

  let conv: MemoryTabConversation | null = null;
  let visible = false;
  let seq = 0;
  let relatedId = '';

  const fail = (error: unknown) => toast(error instanceof Error ? error.message : t('memory.failed'), { tone: 'error' });

  /** Load everything the tab shows; null when storage is not ready. */
  async function load(): Promise<
    | null
    | { related: MemoryItem[]; session?: undefined; project?: undefined; global?: undefined; tokens?: undefined }
    | { related?: undefined; session: MemoryItem[]; project: MemoryItem[] | null; global: MemoryItem[]; tokens: number }
  > {
    const parts = memory.services();
    if (!parts) return null;
    const { scopes, repo } = parts;
    const current = conv;
    const related = relatedId;
    const session: MemoryItem[] = current?.persisted
      ? ((await scopes.session(current.id).list()) as SessionMemoryRow[]).map(row => ({
        key: `session:${row.id}`, scope: 'session', id: row.id, text: row.text, origin: row.origin,
        conversationId: current.id, source: current.title || '', createdAt: row.createdAt, pending: row.status === 'pending',
        suggestedScope: row.suggestedScope,
      }))
      : [];
    const singleLine = (value: unknown) => String(value ?? '').replace(/\s+/g, ' ').trim();
    const fromFiles = (scope: 'project' | 'global', list: Memory[], projectId?: string | null): MemoryItem[] => list.map(m => {
      const body = m.body?.trim() ? m.body : '';
      const text = body || m.description;
      const preview = body && singleLine(body) !== singleLine(m.description) ? m.description : '';
      return {
        key: `${scope}:${projectId || ''}:${m.name}`, scope, projectId, name: m.name,
        text, preview, origin: m.origin,
        source: /^[0-9a-f-]{36}$/i.test(m.source ?? '') ? 'Dari percakapan' : m.source,
        createdAt: m.created, pending: m.status === 'pending',
      };
    });
    if (related) {
      const matches = (files: Memory[]) => files.filter(item => item.source === related);
      const global = fromFiles('global', matches(await scopes.global.list()));
      const projects = (await repo.listProjects({ archived: null })) as Array<{ id: string }>;
      const project = await Promise.all(projects.map(async row =>
        fromFiles('project', matches(await scopes.project(row.id).list()), row.id)));
      return { related: [...global, ...project.flat()] };
    }
    const project = current?.projectId ? fromFiles('project', await scopes.project(current.projectId).list(), current.projectId) : null;
    const global = fromFiles('global', await scopes.global.list());
    const tokens = await memory.estimate(current);
    return { session, project, global, tokens };
  }

  function section(title: string, count: number, caption?: string) {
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

  function list(items: MemoryItem[], emptyText: string) {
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
        const parts = memory.services();
        if (!parts || !conv) throw new Error(t('memory.storage_pending'));
        const result = await parts.scopes.session(conv.id).add(text);
        input.value = '';
        toast(result.action === 'unchanged' ? t('memory.exists') : t('memory.added'));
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
    const cancel = smallButton('Batal', t('memory.cancel_cleanup'), () => { box.hidden = true; open.hidden = false; open.focus(); });
    const confirm = smallButton('Bersihkan', 'Bersihkan blok lama sekarang', async () => {
      try {
        const results = await memory.cleanLegacy();
        const removed = results.filter(r => r.status === 'removed').length;
        const corrupt = results.filter(r => r.status === 'corrupt').length;
        toast(removed ? `Blok lama dihapus dari ${removed} file.` : t('panel.remaining.18'));
        if (corrupt) toast(`${corrupt} file punya penanda rusak dan tidak diubah.`, { tone: 'warning' });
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
    let data: Awaited<ReturnType<typeof load>> | { error: unknown };
    try { data = await load(); } catch (error) { data = { error }; }
    if (mine !== seq) return;
    if (!data || 'error' in data) {
      const empty = document.createElement('div');
      empty.className = 'panel-empty';
      empty.textContent = data && 'error' in data ? t('memory.load_failed') : t('memory.storage_pending');
      body.replaceChildren(empty);
      onCountChange(0);
      return;
    }
    if (data.related) {
      const el = section(t('memory.related'), data.related.length);
      el.append(list(data.related, t('panel.remaining.19')));
      el.append(smallButton('Semua memori', 'Kembali ke semua memori', () => { relatedId = ''; void render(); }));
      body.replaceChildren(el);
      return;
    }
    const all = [...data.session, ...(data.project ?? []), ...data.global];
    const pending = all.filter(item => item.pending);
    const active = (scope: MemoryItem['scope']) => all.filter(item => item.scope === scope && !item.pending);
    const frag = document.createDocumentFragment();

    if (pending.length) {
      const pend = section(t('panel.remaining.20'), pending.length, t('panel.remaining.21'));
      pend.classList.add('is-pending');
      pend.append(list(pending, ''));
      frag.append(pend);
    }
    const sessionEl = section(t('memory.session'), active('session').length);
    sessionEl.append(list(active('session'), conv?.persisted ? t('panel.remaining.22') : t('panel.remaining.23')));
    if (conv?.persisted) sessionEl.append(addForm());
    frag.append(sessionEl);
    if (data.project) {
      const projectEl = section('Proyek', active('project').length);
      projectEl.append(list(active('project'), t('panel.remaining.24')));
      frag.append(projectEl);
    }
    const globalEl = section('Global', active('global').length, 'Berlaku di semua percakapan');
    globalEl.append(list(active('global'), t('panel.remaining.25')), legacyCleanup());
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
        if (data && !data.related) onCountChange(data.session.length + (data.project?.length ?? 0) + data.global.length);
      } catch { /* count stays as it was */ }
    }
  }

  // Session and memory stores have different methods; callers pick by scope, so the union is typed as any.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const storeFor = (item: MemoryItem): any => {
    const parts = memory.services();
    if (!parts) throw new Error(t('memory.storage_pending'));
    const { scopes } = parts;
    if (item.scope === 'session') {
      if (!item.conversationId) throw new Error(t('memory.storage_pending'));
      return scopes.session(item.conversationId);
    }
    if (item.scope === 'project') {
      if (!item.projectId) throw new Error(t('memory.storage_pending'));
      return scopes.project(item.projectId);
    }
    return scopes.global;
  };

  async function onApprove(item: MemoryItem) {
    try {
      if (item.scope === 'session') await storeFor(item).approve(item.id);
      else {
        const store = storeFor(item);
        const current = await store.get(item.name);
        if (current) await store.put({ ...current, status: undefined, approved: true });
      }
      toast(t('memory.approved'), { tone: 'success' });
    } catch (error) { fail(error); }
    await refresh();
  }

  async function onDismiss(item: MemoryItem) {
    try {
      if (item.scope === 'session') await storeFor(item).dismiss(item.id);
      else await storeFor(item).remove(item.name);
      toast(t('memory.dismissed'));
    } catch (error) { fail(error); }
    await refresh();
  }

  async function onSave(item: MemoryItem, text: string) {
    try {
      if (item.scope === 'session') await storeFor(item).edit(item.id, text);
      else {
        const store = storeFor(item);
        const current = await store.get(item.name);
        if (!current) throw new Error(t('memory.missing'));
        await store.put({
          ...current,
          description: text.replace(/\s+/g, ' ').trim().slice(0, 140),
          body: text,
        }, { matchNameOnly: true });
      }
      toast(t('memory.saved'), { tone: 'success' });
      await refresh();
      return true;
    } catch (error) { fail(error); return false; }
  }

  async function onRemove(item: MemoryItem) {
    try {
      const store = storeFor(item);
      const result = item.scope === 'session' ? await store.remove(item.id) : await store.remove(item.name);
      await refresh();
      toast(t('memory.deleted'), {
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

  async function onPromote(item: MemoryItem, target: 'project' | 'global') {
    try {
      const parts = memory.services();
      if (!parts) throw new Error(t('memory.storage_pending'));
      const ref = item.scope === 'session'
        ? { scope: 'session', id: item.id, conversationId: item.conversationId, source: item.conversationId }
        : { scope: 'project', name: item.name, projectId: item.projectId };
      // Promote accepts a discriminated union of session/project refs whose exact id/name fields differ per scope.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const result = await parts.scopes.promote(ref as any, target, { projectId: conv?.projectId });
      const where = target === 'global' ? 'global' : 'proyek';
      toast(result.action === 'unchanged' || result.action === 'updated'
        ? `Sudah ada di memori ${where}; digabung.` : `Dipindah ke memori ${where}. Berlaku di sesi berikutnya.`);
    } catch (error) { fail(error); }
    await refresh();
  }

  async function onApplyNow() {
    try {
      if (!conv) return;
      const result = await memory.applyNow(conv);
      toast(result.applied ? t('memory.applied')
        : result.reason === 'no-session' ? t('memory.applied_new')
          : t('panel.remaining.26'));
    } catch (error) { fail(error); }
  }

  return {
    setConversation(next: MemoryTabConversation | null) {
      const changed = next?.id !== conv?.id || next?.projectId !== conv?.projectId || next?.persisted !== conv?.persisted;
      conv = next;
      if (changed) { relatedId = ''; void refresh(); }
    },
    onShow() { visible = true; void render(); },
    onHide() { visible = false; },
    review(conversationId: string) { relatedId = conversationId; if (visible) void render(); },
    refresh,
  };
}
