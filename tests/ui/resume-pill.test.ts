import { expect, test } from 'bun:test';
import { createResumePill, type CliSessionItem, type ResumePillDeps } from '../../src/ui/resume-pill.js';
import type { AgentId } from '../../src/core/types.js';
import { requireAll, requireElement, requireItem, withDOM, type TestElement } from './dom-fixture.js';
import { conversationFixture, type ConversationFields } from './partial-fixtures.js';

const NOW = Date.now();
const ITEMS: CliSessionItem[] = [
  { id: 'a', agent: 'claude', title: 'Perbaiki tombol simpan', cwd: '/work/app', path: '/sessions/a.jsonl', updatedAt: NOW - 60_000, messageCount: 12 },
  { id: 'b', agent: 'claude', title: 'Tulis dokumentasi', cwd: '/work/docs', path: '/sessions/b.jsonl', updatedAt: NOW - 3_600_000, messageCount: 0 },
];

function conversation(overrides: ConversationFields = {}) {
  return conversationFixture({ id: 'c1', activeAgent: 'claude', loaded: true, running: false, archived: false, deleting: false, messages: [], ...overrides });
}

function makeFakeElement(root: TestElement): TestElement {
  const Ctor = root.constructor as new () => TestElement;
  return new Ctor();
}

/** The panel is appended to document.body; a minimal body is enough for these checks. */
function documentStub(body: TestElement): Document {
  const listeners = new Map<string, EventListenerOrEventListenerObject>();
  const Ctor = body.constructor as new () => TestElement;
  return {
    body,
    createElement: (tag: string) => {
      const node = new Ctor();
      node.tag = tag;
      return node;
    },
    createElementNS: () => new Ctor(),
    addEventListener: (type: string, fn: EventListenerOrEventListenerObject) => listeners.set(type, fn),
    removeEventListener: (type: string) => listeners.delete(type),
    listeners,
  } as unknown as Document;
}

function setup(overrides: Partial<ResumePillDeps> = {}) {
  const imported: { conv: string; item: string }[] = [];
  const pill = createResumePill({
    listSessions: overrides.listSessions ?? (async () => ITEMS),
    importSession: async (conv, item) => { imported.push({ conv: conv.id, item: item.id }); return true; },
    toast: () => {},
  });
  return { pill, imported };
}

test('the Resume pill is visible only on an empty chat and is disabled for agents without readable sessions', () => withDOM(async root => {
  const { pill } = setup();
  pill.render(conversation({ messages: [{ role: 'user', text: 'halo' }] }));
  expect(pill.el.hidden).toBe(true);
  pill.render(conversation());
  expect(pill.el.hidden).toBe(false);
  expect(pill.el.disabled).toBe(false);
  pill.render(conversation({ activeAgent: 'agy' }));
  expect(pill.el.disabled).toBe(false);
  pill.render(conversation({ activeAgent: 'belum-ada' as AgentId }));
  expect(pill.el.disabled).toBe(true);
  expect(pill.el.title).toContain('belum didukung');
  root.append(pill.el);
}));

test('the list shows sessions newest first and filters by title or folder', () => withDOM(async (root) => {
  const body = makeFakeElement(root);
  const { pill } = setup();
  pill.render(conversation());
  const original = globalThis.document;
  globalThis.document = documentStub(body);
  try {
    pill.el.dispatchEvent(new Event('click'));
    await Bun.sleep(5);
    const titles = requireAll(body, '.resume-item-title').map(node => node.textContent);
    expect(titles).toEqual(['Perbaiki tombol simpan', 'Tulis dokumentasi']);
  } finally {
    globalThis.document = original;
  }
}));

test('picking a session imports it into the chat and closes the panel', () => withDOM(async root => {
  const body = makeFakeElement(root);
  const { pill, imported } = setup();
  const conv = conversation();
  pill.render(conv);
  const original = globalThis.document;
  globalThis.document = documentStub(body);
  try {
    pill.el.dispatchEvent(new Event('click'));
    await Bun.sleep(5);
    requireElement(body, '.resume-item').dispatchEvent(new Event('click'));
    await Bun.sleep(5);
    expect(imported).toEqual([{ conv: 'c1', item: 'a' }]);
    expect(body.querySelector('.resume-panel')).toBeNull();
  } finally {
    globalThis.document = original;
  }
}));

test('the panel reports an empty folder and an error with a retry, in Indonesian', () => withDOM(async root => {
  const body = makeFakeElement(root);
  let attempts = 0;
  const { pill } = setup({
    listSessions: async () => {
      attempts += 1;
      if (attempts === 1) throw new Error('boom');
      return [];
    },
  });
  pill.render(conversation());
  const original = globalThis.document;
  globalThis.document = documentStub(body);
  try {
    pill.el.dispatchEvent(new Event('click'));
    await Bun.sleep(5);
    const status = requireItem(requireAll(body, '.resume-panel-status'), node => node.className.includes('is-error'), 'is-error');
    expect(status.textContent).toContain('Gagal membaca sesi');
    requireElement(body, '.btn-retry').dispatchEvent(new Event('click'));
    await Bun.sleep(5);
    expect(requireElement(body, '.resume-panel-status').textContent).toBe('Belum ada sesi Claude Code yang bisa dilanjutkan.');
  } finally {
    globalThis.document = original;
  }
}));

test('the search box narrows the list by title or folder', () => withDOM(async root => {
  const body = makeFakeElement(root);
  const { pill } = setup();
  pill.render(conversation());
  const original = globalThis.document;
  globalThis.document = documentStub(body);
  try {
    pill.el.dispatchEvent(new Event('click'));
    await Bun.sleep(5);
    const search = requireElement(body, '.resume-panel-search');
    search.value = 'docs';
    search.dispatchEvent(new Event('input'));
    const titles = requireAll(body, '.resume-item-title').map(node => node.textContent);
    expect(titles).toEqual(['Tulis dokumentasi']);
    search.value = 'tidak ada';
    search.dispatchEvent(new Event('input'));
    expect(requireElement(body, '.resume-panel-list').textContent).toContain('Tidak ada sesi yang cocok.');
  } finally {
    globalThis.document = original;
  }
}));

test('switching the agent while the panel is open reloads its sessions for the new agent', () => withDOM(async root => {
  const body = makeFakeElement(root);
  const asked: string[] = [];
  const { pill } = setup({
    listSessions: async agent => {
      asked.push(agent);
      return agent === 'codex' ? [{ id: 'x', agent: 'codex', title: 'Sesi Codex', cwd: '/work/c', path: '/sessions/x.jsonl', updatedAt: NOW, messageCount: 1 }] : ITEMS;
    },
  });
  const conv = conversation();
  pill.render(conv);
  const original = globalThis.document;
  globalThis.document = documentStub(body);
  try {
    pill.el.dispatchEvent(new Event('click'));
    await Bun.sleep(5);
    conv.activeAgent = 'codex';
    pill.render(conv);
    await Bun.sleep(5);
    expect(asked).toEqual(['claude', 'codex']);
    expect(requireAll(body, '.resume-item-title').map(node => node.textContent)).toEqual(['Sesi Codex']);
  } finally {
    globalThis.document = original;
  }
}));
