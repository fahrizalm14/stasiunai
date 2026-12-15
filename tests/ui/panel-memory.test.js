import { expect, test } from 'bun:test';
import { waitFor, withDOM } from './dom-fixture.js';
import { createMemoryTab } from '../../src/ui/panel-memory.js';
import { createPanelNavigation } from '../../src/ui/panel-navigation.js';

const click = el => el.dispatchEvent(new Event('click'));
const key = (el, name) => el.dispatchEvent(Object.assign(new Event('keydown', { cancelable: true }), { key: name }));
const texts = (root, cls) => root.querySelectorAll(cls).map(el => el.textContent);
const button = (root, label) => root.querySelectorAll('button').find(b => b.textContent === label);
const titles = root => texts(root, '.memory-section-title').map((_, i) =>
  `${texts(root, '.memory-section-label')[i]} ${texts(root, '.memory-section-count')[i]}`);

function fakeMemory() {
  const calls = [];
  let rows = [
    { id: 's1', text: 'Fokus modul memori', status: 'active', origin: 'manual', createdAt: Date.now() - 60_000 },
    { id: 's2', text: 'Pengguna suka ringkas', status: 'pending', origin: 'auto', suggestedScope: 'global', createdAt: Date.now() },
  ];
  const files = { global: [{ name: 'bahasa', description: 'Jawab dalam <b>Bahasa</b>', origin: 'manual' }], project: [] };
  const fileStore = scope => ({
    list: async () => files[scope],
    get: async name => files[scope].find(m => m.name === name),
    put: async m => { calls.push(['put', scope, m.description]); return { action: 'updated' }; },
    remove: async name => { calls.push(['remove', scope, name]); files[scope] = files[scope].filter(m => m.name !== name); return { removed: true }; },
    undo: async () => { calls.push(['undo', scope]); },
  });
  const scopes = {
    global: fileStore('global'),
    project: () => fileStore('project'),
    session: () => ({
      list: async () => rows,
      add: async text => { calls.push(['add', text]); return { action: 'created' }; },
      edit: async (id, text) => { calls.push(['edit', id, text]); rows = rows.map(r => (r.id === id ? { ...r, text } : r)); },
      remove: async id => { calls.push(['remove-session', id]); rows = rows.filter(r => r.id !== id); return { removed: true, previous: 'Fokus modul memori' }; },
      restore: async (id, text) => { calls.push(['restore', id, text]); },
      approve: async id => { calls.push(['approve', id]); rows = rows.map(r => (r.id === id ? { ...r, status: 'active' } : r)); },
      dismiss: async id => { calls.push(['dismiss', id]); rows = rows.filter(r => r.id !== id); },
    }),
    promote: async (ref, target) => { calls.push(['promote', ref.id ?? ref.name, target]); return { action: 'created' }; },
  };
  return {
    calls,
    memory: {
      services: () => ({ scopes }),
      estimate: async () => 42,
      applyNow: async () => { calls.push(['apply']); return { applied: true }; },
      cleanLegacy: async () => { calls.push(['clean']); return [{ status: 'removed' }]; },
    },
  };
}

test('memory tab shows pending approvals, three scopes with counts, cards and the token line', () => withDOM(async () => {
  const { memory, calls } = fakeMemory();
  const view = document.createElement('div');
  const toasts = [];
  let count = 0;
  const tab = createMemoryTab(view, { memory, toast: (m, o) => toasts.push([m, o]), onCountChange: n => { count = n; }, getHome: () => '/home/x' });
  tab.setConversation({ id: 'c1', persisted: true, projectId: 'p1', title: 'Obrolan' });
  tab.onShow();
  await waitFor(() => titles(view).length, 4);

  expect(titles(view)).toEqual(['Menunggu persetujuanmu 1', 'Sesi ini 1', 'Proyek 0', 'Global 1']);
  expect(texts(view, '.memory-section-caption')).toContain('Berlaku di semua percakapan');
  expect(texts(view, '.memory-card-text')).toEqual(['Pengguna suka ringkas', 'Fokus modul memori', 'Jawab dalam <b>Bahasa</b>']);
  const metas = texts(view, '.memory-card-meta');
  expect(metas[0]).toContain('Otomatis');
  expect(metas[0]).toContain('Saran: jadikan global');
  expect(metas[1]).toContain('Dari kamu · Obrolan');
  expect(view.querySelector('.memory-tokens').textContent).toBe('Dikirim ke agen tiap sesi baru: ~42 token (perkiraan)');
  expect(count).toBe(3);

  const pendingCard = view.querySelector('.memory-card');
  expect(pendingCard.tabIndex).toBe(0);
  expect(pendingCard.getAttribute('aria-label')).toBe('Memori: Pengguna suka ringkas');
  click(button(pendingCard, 'Setujui'));
  await waitFor(() => titles(view).length, 3);
  expect(calls).toContainEqual(['approve', 's2']);
}));

test('memory card actions: edit inline, delete with undo, promote, dismiss, apply and legacy cleanup', () => withDOM(async () => {
  const { memory, calls } = fakeMemory();
  const view = document.createElement('div');
  const toasts = [];
  const tab = createMemoryTab(view, { memory, toast: (m, o) => toasts.push([m, o]), getHome: () => '/home/x' });
  tab.setConversation({ id: 'c1', persisted: true, projectId: 'p1', title: 'Obrolan' });
  tab.onShow();
  await waitFor(() => titles(view).length, 4);

  click(button(view, 'Abaikan'));
  await waitFor(() => titles(view).length, 3);
  expect(calls).toContainEqual(['dismiss', 's2']);

  const sessionCard = view.querySelector('.memory-card');
  expect(button(sessionCard, 'Jadikan proyek')).toBeTruthy();
  click(button(sessionCard, 'Edit'));
  const input = sessionCard.querySelector('.memory-edit-input');
  expect(input.getAttribute('aria-label')).toBe('Isi memori');
  input.value = 'Fokus tab memori';
  key(input, 'Enter');
  await waitFor(() => calls.some(c => c[0] === 'edit'), true);
  expect(calls).toContainEqual(['edit', 's1', 'Fokus tab memori']);
  await waitFor(() => view.querySelector('.memory-card-text')?.textContent, 'Fokus tab memori');

  click(button(view.querySelector('.memory-card'), 'Jadikan global'));
  await waitFor(() => calls.some(c => c[0] === 'promote'), true);
  expect(calls).toContainEqual(['promote', 's1', 'global']);

  click(button(view.querySelector('.memory-card'), 'Hapus'));
  await waitFor(() => toasts.some(([m]) => m === 'Memori dihapus.'), true);
  const [, undo] = toasts.find(([m]) => m === 'Memori dihapus.');
  expect(undo.actionLabel).toBe('Urungkan');
  await undo.onAction();
  expect(calls).toContainEqual(['restore', 's1', 'Fokus modul memori']);

  click(button(view, 'Terapkan sekarang'));
  await waitFor(() => calls.some(c => c[0] === 'apply'), true);

  click(button(view, 'Bersihkan blok lama di file agen'));
  const confirm = view.querySelector('.memory-confirm');
  expect(confirm.hidden).toBe(false);
  expect(texts(confirm, 'li')).toEqual(['/home/x/.claude/CLAUDE.md', '/home/x/.codex/AGENTS.md', '/home/x/.gemini/AGENTS.md']);
  expect(calls.some(c => c[0] === 'clean')).toBe(false);
  click(button(confirm, 'Bersihkan'));
  await waitFor(() => calls.some(c => c[0] === 'clean'), true);
}));

test('memory tool is registered in the right panel launcher with a count', () => withDOM(async () => {
  const nav = createPanelNavigation({
    active: '', opened: [], onSelect() {}, onClosePanel() {}, openFile() {}, openWeb() {}, openArtifact() {},
  });
  const row = nav.body.querySelectorAll('.panel-launch-row').find(b => b.dataset.tool === 'memory');
  expect(row.textContent).toContain('Memori');
  nav.setCount('memory', 3);
  expect(row.textContent).toContain('3 memori');
  nav.select('memory');
  expect(nav.getActive()).toBe('memory');
  expect(nav.getView('memory')).toBeTruthy();
}));
