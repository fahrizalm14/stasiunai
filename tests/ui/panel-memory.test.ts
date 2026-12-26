import { expect, test } from 'bun:test';
import { requireAll, requireElement, requireItem, requireLast, requireMatch, waitFor, withDOM, type TestElement } from './dom-fixture.js';
import { partial } from './partial-fixtures.js';
import { createMemoryTab } from '../../src/ui/panel-memory.js';
import { createPanelNavigation } from '../../src/ui/panel-navigation.js';
import { createConversationService } from '../../src/core/conversations.js';
import { openStore } from '../../src/core/store/repo.js';
import { createNodePlatform } from '../../src/platform/node.js';
import { createMemoryServices } from '../../src/ui/memory-services.js';
import { createStore } from '../../src/ui/state.js';
import { createChatTurns } from '../../src/ui/turns.js';
import { PLAN_PERMISSION_INSTRUCTION } from '../../src/core/permission-block.js';
import { withStoreDir } from '../store/fixture.js';
import type { Memory, MemoryInput } from '../../src/core/memory/format.js';
import type { SessionItem } from '../../src/core/memory/prefix.js';
import type {
  MemoryRef, MemoryScopes, PromoteResult, SessionAddResult, SessionEditResult, SessionRemoveResult, SessionScope,
} from '../../src/core/memory/scopes.js';
import type { MemoryStore, PutOptions, PutResult, RemoveResult } from '../../src/core/memory/store.js';
import type { SessionMemoryRow } from '../../src/core/store/session-memories.js';
import type { AgentId } from '../../src/core/types.js';
import type { Platform } from '../../src/platform/contract.js';

type MemoryService = ReturnType<typeof createMemoryServices>;
type MemoryServiceParts = NonNullable<ReturnType<MemoryService['services']>>;
type ScopeKey = 'global' | 'project';

const click = (el: EventTarget) => el.dispatchEvent(new Event('click'));
const key = (el: EventTarget, name: string) => el.dispatchEvent(Object.assign(new Event('keydown', { cancelable: true }), { key: name }));
const texts = (root: ParentNode, cls: string) => requireAll(root, cls).map(el => el.textContent);
const button = (root: ParentNode, label: string) => requireMatch(root, 'button', b => b.textContent === label);
const hasButton = (root: ParentNode, label: string) => requireAll(root, 'button').some(b => b.textContent === label);
const titles = (root: ParentNode) => texts(root, '.memory-section-title').map((_, i) =>
  `${texts(root, '.memory-section-label')[i]} ${texts(root, '.memory-section-count')[i]}`);
const isUndoToast = (value: object | undefined): value is { actionLabel?: string; onAction?: () => Promise<void> } =>
  Boolean(value && 'actionLabel' in value && 'onAction' in value);

function fakeMemory() {
  const calls: Array<Array<string | undefined>> = [];
  let rows: SessionItem[] = [
    partial<SessionItem>({ id: 's1', text: 'Fokus modul memori', status: 'active', origin: 'manual', createdAt: Date.now() - 60_000 }),
    partial<SessionItem>({ id: 's2', text: 'Pengguna suka ringkas', status: 'pending', origin: 'auto', suggestedScope: 'global', createdAt: Date.now() }),
  ];
  const files: Record<ScopeKey, Memory[]> = {
    global: [{ name: 'bahasa', type: 'user', description: 'Jawab dalam <b>Bahasa</b>', body: '', origin: 'manual' }],
    project: [],
  };
  const fileStore = (scope: ScopeKey): MemoryStore => partial<MemoryStore>({
    list: async () => files[scope],
    get: async name => files[scope].find(m => m.name === name) ?? null,
    put: async m => { calls.push(['put', scope, String(m.description ?? '')]); return partial<PutResult>({ action: 'updated' }); },
    remove: async name => { calls.push(['remove', scope, name]); files[scope] = files[scope].filter(m => m.name !== name); return partial<RemoveResult>({ removed: true }); },
    undo: async () => { calls.push(['undo', scope]); return true; },
  });
  const scopes: MemoryScopes = partial<MemoryScopes>({
    global: fileStore('global'),
    project: () => fileStore('project'),
    session: () => partial<SessionScope>({
      list: async () => rows,
      add: async text => { calls.push(['add', text]); return partial<SessionAddResult>({ action: 'created' }); },
      edit: async (id, text) => { calls.push(['edit', id, text]); rows = rows.map(r => (r.id === id ? { ...r, text } : r)); return partial<SessionEditResult>({ action: 'updated' }); },
      remove: async id => { calls.push(['remove-session', id]); rows = rows.filter(r => r.id !== id); return partial<SessionRemoveResult>({ removed: true, previous: 'Fokus modul memori' }); },
      restore: async (id, text) => { calls.push(['restore', id, text]); return partial<SessionMemoryRow>({ id, text }); },
      approve: async id => { calls.push(['approve', id]); rows = rows.map(r => (r.id === id ? { ...r, status: 'active' } : r)); return partial<SessionMemoryRow>({ id, status: 'active' }); },
      dismiss: async id => { calls.push(['dismiss', id]); rows = rows.filter(r => r.id !== id); return true; },
    }),
    promote: async (ref: MemoryRef, target) => {
      calls.push(['promote', ref.scope === 'session' ? ref.id : ref.name, target]);
      return partial<PromoteResult>({ action: 'created' });
    },
  });
  return {
    calls,
    memory: partial<MemoryService>({
      services: () => partial<MemoryServiceParts>({ scopes }),
      estimate: async () => 42,
      applyNow: async () => { calls.push(['apply']); return { applied: true }; },
      cleanLegacy: async () => { calls.push(['clean']); return [{ path: '', status: 'removed' }]; },
    }),
  };
}

test('memory tab shows pending approvals, three scopes with counts, cards and the token line', () => withDOM(async () => {
  const { memory, calls } = fakeMemory();
  const view = document.createElement('div');
  const toasts: Array<[string, object | undefined]> = [];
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
  expect(requireElement(view, '.memory-tokens').textContent).toBe('Dikirim ke agen tiap sesi baru: ~42 token (perkiraan)');
  expect(count).toBe(3);

  const pendingCard = requireElement<HTMLElement>(view, '.memory-card');
  expect(pendingCard.tabIndex).toBe(0);
  expect(pendingCard.getAttribute('aria-label')).toBe('Memori: Pengguna suka ringkas');
  click(button(pendingCard, 'Setujui'));
  await waitFor(() => titles(view).length, 3);
  expect(calls).toContainEqual(['approve', 's2']);
}));

test('memory card actions: edit inline, delete with undo, promote, dismiss, apply and legacy cleanup', () => withDOM(async () => {
  const { memory, calls } = fakeMemory();
  const view = document.createElement('div');
  const toasts: Array<[string, object | undefined]> = [];
  const tab = createMemoryTab(view, { memory, toast: (m, o) => toasts.push([m, o]), getHome: () => '/home/x' });
  tab.setConversation({ id: 'c1', persisted: true, projectId: 'p1', title: 'Obrolan' });
  tab.onShow();
  await waitFor(() => titles(view).length, 4);

  click(button(view, 'Abaikan'));
  await waitFor(() => titles(view).length, 3);
  expect(calls).toContainEqual(['dismiss', 's2']);

  const sessionCard = requireElement(view, '.memory-card');
  expect(button(sessionCard, 'Jadikan proyek')).toBeTruthy();
  click(button(sessionCard, 'Edit'));
  const input = requireElement<TestElement>(sessionCard, '.memory-edit-input');
  expect(input.getAttribute('aria-label')).toBe('Isi memori');
  input.value = 'Fokus tab memori';
  key(input, 'Enter');
  await waitFor(() => calls.some(c => c[0] === 'edit'), true);
  expect(calls).toContainEqual(['edit', 's1', 'Fokus tab memori']);
  await waitFor(() => view.querySelector('.memory-card-text')?.textContent, 'Fokus tab memori');

  click(button(requireElement(view, '.memory-card'), 'Jadikan global'));
  await waitFor(() => calls.some(c => c[0] === 'promote'), true);
  expect(calls).toContainEqual(['promote', 's1', 'global']);

  click(button(requireElement(view, '.memory-card'), 'Hapus'));
  await waitFor(() => toasts.some(([m]) => m === 'Memori dihapus.'), true);
  const [, undo] = requireItem(toasts, ([m]) => m === 'Memori dihapus.', 'Expected delete toast');
  if (!isUndoToast(undo) || !undo.onAction) throw new Error('Expected undo toast action');
  expect(undo.actionLabel).toBe('Urungkan');
  await undo.onAction();
  expect(calls).toContainEqual(['restore', 's1', 'Fokus modul memori']);

  click(button(view, 'Terapkan sekarang'));
  await waitFor(() => calls.some(c => c[0] === 'apply'), true);

  click(button(view, 'Bersihkan blok lama di file agen'));
  const confirm = requireElement<TestElement>(view, '.memory-confirm');
  expect(confirm.hidden).toBe(false);
  expect(texts(confirm, 'li')).toEqual(['/home/x/.claude/CLAUDE.md', '/home/x/.codex/AGENTS.md', '/home/x/.gemini/AGENTS.md']);
  expect(calls.some(c => c[0] === 'clean')).toBe(false);
  click(button(confirm, 'Bersihkan'));
  await waitFor(() => calls.some(c => c[0] === 'clean'), true);
}));

test('memory tool is registered in the right panel launcher with a count', () => withDOM(async shell => {
  const nav = createPanelNavigation({
    shell,
    active: '', opened: [], onSelect() {}, onClosePanel() {}, openFile() {}, openArtifact() {},
  });
  const row = requireMatch<TestElement>(nav.body, '.panel-launch-row', b => b.dataset.tool === 'memory');
  expect(row.textContent).toContain('Memori');
  nav.setCount('memory', 3);
  expect(row.textContent).toContain('3 memori');
  nav.select('memory');
  expect(nav.getActive()).toBe('memory');
  expect(nav.getView('memory')).toBeTruthy();
}));

test('each launcher row names its own count', () => withDOM(shell => {
  const nav = createPanelNavigation({
    shell,
    active: '', opened: [], onSelect() {}, onClosePanel() {}, openFile() {}, openArtifact() {},
  });
  const row = (id: string) => requireMatch<TestElement>(nav.body, '.panel-launch-row', b => b.dataset.tool === id);
  nav.setCount('tasks', 0);
  expect(row('tasks').textContent).toContain('Tidak ada pekerjaan');
  nav.setCount('tasks', 2);
  expect(row('tasks').textContent).toContain('2 berjalan');
  expect(row('tasks').textContent).not.toContain('artefak');
  nav.setCount('artifacts', 0);
  expect(row('artifacts').textContent).toContain('Belum ada artefak');
  nav.setCount('changes', 1);
  expect(row('changes').textContent).toContain('1 file berubah');
}));

test('Terapkan sekarang sends each resumed CLI the memory missing from its own snapshot', () => withDOM(() => withStoreDir(async dir => {
  const nodePlatform = createNodePlatform();
  const repo = await openStore(nodePlatform, { dir });
  const chats = createConversationService(nodePlatform, repo);
  let spawned = false;
  const platform: Platform = {
    ...nodePlatform,
    kind: 'fake',
    fs: { ...nodePlatform.fs, home: async () => dir },
    proc: {
      ...nodePlatform.proc,
      spawn() {
        spawned = true;
        throw new Error('Real agent processes are disabled in this test');
      },
    },
  };
  const memory = createMemoryServices({ getPlatform: () => platform, getRepo: () => repo, root: dir });
  const store = createStore();
  store.state.platformMode = 'bridge';
  store.state.modelsByAgent.codex = [{ id: 'codex-test', label: 'Codex', efforts: ['medium'] }];
  store.state.modelsByAgent.agy = [{ id: 'agy-test', label: 'Antigravity', efforts: ['medium'] }];
  const conv = store.getActiveConversation();
  conv.cwd = dir;
  conv.activePermission = 'read-only';

  const runs: Array<{ agent: AgentId; prompt: string; sessionId: string | null | undefined }> = [];
  const turns = createChatTurns({
    store,
    getPlatform: () => platform,
    getChats: () => chats,
    prepareContext: async input => {
      const prepared = await memory.prepareContext({ ...input, fromAgent: input.fromAgent ?? undefined });
      return prepared ? { ...prepared, handoff: prepared.handoff ?? undefined } : null;
    },
    async *startTurn(_platform, agent, { prompt, sessionId }) {
      runs.push({ agent, prompt, sessionId });
      yield { type: 'session', sessionId: sessionId ?? `test-${agent}` };
      yield { type: 'text', delta: 'Siap.' };
      yield { type: 'done', status: 'success' };
    },
  });
  async function send(agent: AgentId, prompt: string) {
    conv.activeAgent = agent;
    conv.activeModel = `${agent}-test`;
    expect(turns.send(prompt)).toBe(true);
    await waitFor(() => conv.running, false);
    return requireLast(runs, 'Expected recorded run');
  }

  const agy = await send('agy', 'Mulai sesi lama.');
  expect(agy.prompt).not.toContain('Preferensi Alpha');

  const services = memory.services();
  if (!services) throw new Error('Memory services unavailable');
  const { scopes } = services;
  await scopes.global.put({ name: 'alpha', type: 'user', description: 'Preferensi Alpha' });
  const codex = await send('codex', 'Mulai sesi baru.');
  expect(codex.prompt).toContain('Preferensi Alpha');
  expect(codex.prompt).not.toContain('Preferensi Beta');

  await scopes.global.put({ name: 'beta', type: 'user', description: 'Preferensi Beta' });
  const view = document.createElement('div');
  const toasts: string[] = [];
  const tab = createMemoryTab(view, { memory, toast: message => toasts.push(message) });
  tab.setConversation(conv);
  tab.onShow();
  await waitFor(() => hasButton(view, 'Terapkan sekarang'), true);
  expect(conv.activeAgent).toBe('codex');
  click(button(view, 'Terapkan sekarang'));
  await waitFor(() => toasts.at(-1), 'Perubahan memori dikirim bersama pesanmu berikutnya.');

  const old = await send('agy', 'Lanjutkan sesi lama.');
  expect(old).toMatchObject({ agent: 'agy', sessionId: 'test-agy' });
  expect(old.prompt).toContain('Preferensi Alpha');
  expect(old.prompt).toContain('Preferensi Beta');
  const recent = await send('codex', 'Lanjutkan sesi baru.');
  expect(recent).toMatchObject({ agent: 'codex', sessionId: 'test-codex' });
  expect(recent.prompt).not.toContain('Preferensi Alpha');
  expect(recent.prompt).toContain('Preferensi Beta');

  const resumed = (await send('codex', 'Kirim lagi.')).prompt;
  expect(recent.prompt).toContain('"preset":"Plan"');
  expect(resumed).toBe(`Kirim lagi.\n\n${PLAN_PERMISSION_INSTRUCTION}`);
  expect(resumed).not.toContain('Preferensi Beta');
  expect(runs).toHaveLength(5);
  expect(spawned).toBe(false);
})), 15_000);

test('workspace launcher updates labels and counts when the language changes', () => withDOM(async shell => {
  const { setLocale } = await import('../../src/core/i18n/index.js');
  const nav = createPanelNavigation({
    shell,
    active: '', opened: [], onSelect() {}, onClosePanel() {}, openFile() {}, openArtifact() {},
  });
  const row = requireMatch<TestElement>(nav.body, '.panel-launch-row', b => b.dataset.tool === 'memory');
  nav.setCount('memory', 3);
  try {
    setLocale('en');
    expect(row.textContent).toContain('Memory');
    expect(row.textContent).toContain('3 memories');
  } finally {
    setLocale('id');
  }
}));

test('long global and project memories expand in place and edit their full body', () => withDOM(async () => {
  const tail = ' BAGIAN_AKHIR_UTUH_TIDAK_HILANG';
  const fullGlobal = `${'Awal memori panjang. '.repeat(8).trim()}${tail}`;
  const fullProject = `${'Catatan proyek detail. '.repeat(8).trim()} AKHIR_PROYEK`;
  const files: Record<ScopeKey, Memory[]> = {
    global: [
      { name: 'panjang', type: 'user', description: fullGlobal.slice(0, 140), body: fullGlobal, origin: 'manual' },
      { name: 'lama', type: 'user', description: 'Memori lama tanpa body', body: '', origin: 'manual' },
    ],
    project: [
      { name: 'proyek-panjang', type: 'project', description: fullProject.slice(0, 140), body: fullProject, origin: 'manual' },
    ],
  };
  const saved: Array<{ scope: ScopeKey; m: MemoryInput; opts: PutOptions | undefined }> = [];
  const savedBody = (index: number) => {
    const body = saved[index].m.body;
    if (typeof body !== 'string') throw new Error('Expected string body');
    return body;
  };
  const fileStore = (scope: ScopeKey): MemoryStore => partial<MemoryStore>({
    list: async () => files[scope],
    get: async name => files[scope].find(m => m.name === name) ?? null,
    put: async (m, opts) => {
      saved.push({ scope, m, opts });
      files[scope] = files[scope].map(item => (item.name === m.name ? {
        ...item,
        name: typeof m.name === 'string' ? m.name : item.name,
        description: typeof m.description === 'string' ? m.description : item.description,
        body: typeof m.body === 'string' ? m.body : item.body,
      } : item));
      return partial<PutResult>({ action: 'updated' });
    },
    remove: async () => partial<RemoveResult>({ removed: true }),
    undo: async () => true,
  });
  const scopes: MemoryScopes = partial<MemoryScopes>({
    global: fileStore('global'),
    project: () => fileStore('project'),
    session: () => partial<SessionScope>({ list: async () => [] }),
    promote: async () => partial<PromoteResult>({ action: 'created' }),
  });
  const view = document.createElement('div');
  const tab = createMemoryTab(view, {
    memory: partial<MemoryService>({
      services: () => partial<MemoryServiceParts>({ scopes }),
      estimate: async () => 12,
      applyNow: async () => ({ applied: true }),
      cleanLegacy: async () => [],
    }),
    toast: () => {},
  });
  tab.setConversation({ id: 'c1', persisted: true, projectId: 'p1', title: 'Obrolan' });
  tab.onShow();
  await waitFor(() => view.querySelectorAll('.memory-card').length, 3);

  const cards = requireAll<TestElement>(view, '.memory-card');
  const projectCard = requireItem(cards, c => c.dataset.key === 'project:p1:proyek-panjang', 'Expected project card');
  const globalCard = requireItem(cards, c => c.dataset.key === 'global::panjang', 'Expected global card');
  const legacyCard = requireItem(cards, c => c.dataset.key === 'global::lama', 'Expected legacy card');

  expect(requireElement(projectCard, '.memory-card-text').textContent).toBe(`${fullProject.slice(0, 140)}…`);
  expect(requireElement(globalCard, '.memory-card-text').textContent).toBe(`${fullGlobal.slice(0, 140)}…`);
  expect(legacyCard.querySelector('.memory-card-toggle')).toBeNull();
  expect(requireElement(legacyCard, '.memory-card-text').textContent).toBe('Memori lama tanpa body');

  const toggle = requireElement(globalCard, '.memory-card-toggle');
  expect(toggle.textContent).toBe('Selengkapnya');
  expect(toggle.getAttribute('aria-expanded')).toBe('false');
  click(toggle);
  expect(requireElement(globalCard, '.memory-card-text').textContent).toBe(fullGlobal);
  expect(toggle.textContent).toBe('Ringkas');
  expect(toggle.getAttribute('aria-expanded')).toBe('true');
  click(toggle);
  expect(requireElement(globalCard, '.memory-card-text').textContent).toBe(`${fullGlobal.slice(0, 140)}…`);

  // Editing while collapsed still loads the full body and preserves the untouched tail.
  click(button(globalCard, 'Edit'));
  const input = requireElement<TestElement>(globalCard, '.memory-edit-input');
  expect(input.value).toBe(fullGlobal);
  input.value = input.value.replace('Awal memori panjang.', 'Revisi awal memori.');
  key(input, 'Enter');
  await waitFor(() => saved.length, 1);
  expect(saved[0].opts).toEqual({ matchNameOnly: true });
  expect(savedBody(0).startsWith('Revisi awal memori.')).toBe(true);
  expect(savedBody(0).endsWith(tail)).toBe(true);
  expect(saved[0].m.description).toBe(savedBody(0).replace(/\s+/g, ' ').trim().slice(0, 140));
  await waitFor(() => requireAll<TestElement>(view, '.memory-card').find(c => c.dataset.key === 'global::panjang')
    ?.querySelector('.memory-card-text')?.textContent?.startsWith('Revisi awal memori.'), true);

  // Legacy memory without body can still be edited normally.
  const freshLegacy = requireMatch<TestElement>(view, '.memory-card', c => c.dataset.key === 'global::lama');
  click(button(freshLegacy, 'Edit'));
  const legacyInput = requireElement<TestElement>(freshLegacy, '.memory-edit-input');
  expect(legacyInput.value).toBe('Memori lama tanpa body');
  legacyInput.value = 'Memori lama diperbarui';
  key(legacyInput, 'Enter');
  await waitFor(() => saved.length, 2);
  expect(saved[1].m.body).toBe('Memori lama diperbarui');
  expect(saved[1].m.description).toBe('Memori lama diperbarui');
}));
