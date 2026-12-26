import { expect, test } from 'bun:test';
import { createResumePill } from '../../src/ui/resume-pill.js';
import { withDOM } from './dom-fixture.js';

const NOW = Date.now();
const ITEMS = [
  { id: 'a', agent: 'claude', title: 'Perbaiki tombol simpan', cwd: '/work/app', updatedAt: NOW - 60_000, messageCount: 12 },
  { id: 'b', agent: 'claude', title: 'Tulis dokumentasi', cwd: '/work/docs', updatedAt: NOW - 3_600_000, messageCount: 0 },
];

function conversation(overrides = {}) {
  return { id: 'c1', activeAgent: 'claude', loaded: true, running: false, archived: false, deleting: false, messages: [], ...overrides };
}

/** The panel is appended to document.body; a minimal body is enough for these checks. */
function documentStub(body) {
  const listeners = new Map();
  return {
    body,
    createElement: tag => {
      const node = new (body.constructor)();
      node.tag = tag;
      return node;
    },
    createElementNS: () => new (body.constructor)(),
    addEventListener: (type, fn) => listeners.set(type, fn),
    removeEventListener: type => listeners.delete(type),
    listeners,
  };
}

function setup(withDocument, overrides = {}) {
  const imported = [];
  const pill = createResumePill({
    listSessions: overrides.listSessions ?? (async () => ITEMS),
    importSession: async (conv, item) => { imported.push({ conv: conv.id, item: item.id }); return true; },
    toast: () => {},
  });
  return { pill, imported, withDocument };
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
  pill.render(conversation({ activeAgent: 'belum-ada' }));
  expect(pill.el.disabled).toBe(true);
  expect(pill.el.title).toContain('belum didukung');
  root.append(pill.el);
}));

test('the list shows sessions newest first and filters by title or folder', () => withDOM(async (root) => {
  const body = new (root.constructor)();
  const { pill } = setup();
  pill.render(conversation());
  const original = globalThis.document;
  globalThis.document = documentStub(body);
  try {
    pill.el.dispatchEvent(new Event('click'));
    await Bun.sleep(5);
    const titles = [...body.querySelectorAll('.resume-item-title')].map(node => node.textContent);
    expect(titles).toEqual(['Perbaiki tombol simpan', 'Tulis dokumentasi']);
  } finally {
    globalThis.document = original;
  }
}));

test('picking a session imports it into the chat and closes the panel', () => withDOM(async root => {
  const body = new (root.constructor)();
  const { pill, imported } = setup();
  const conv = conversation();
  pill.render(conv);
  const original = globalThis.document;
  globalThis.document = documentStub(body);
  try {
    pill.el.dispatchEvent(new Event('click'));
    await Bun.sleep(5);
    body.querySelector('.resume-item').dispatchEvent(new Event('click'));
    await Bun.sleep(5);
    expect(imported).toEqual([{ conv: 'c1', item: 'a' }]);
    expect(body.querySelector('.resume-panel')).toBeNull();
  } finally {
    globalThis.document = original;
  }
}));

test('the panel reports an empty folder and an error with a retry, in Indonesian', () => withDOM(async root => {
  const body = new (root.constructor)();
  let attempts = 0;
  const { pill } = setup(undefined, {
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
    const status = body.querySelectorAll('.resume-panel-status').find(node => node.className.includes('is-error'));
    expect(status.textContent).toContain('Gagal membaca sesi');
    body.querySelector('.btn-retry').dispatchEvent(new Event('click'));
    await Bun.sleep(5);
    expect(body.querySelector('.resume-panel-status').textContent).toBe('Belum ada sesi Claude Code yang bisa dilanjutkan.');
  } finally {
    globalThis.document = original;
  }
}));

test('the search box narrows the list by title or folder', () => withDOM(async root => {
  const body = new (root.constructor)();
  const { pill } = setup();
  pill.render(conversation());
  const original = globalThis.document;
  globalThis.document = documentStub(body);
  try {
    pill.el.dispatchEvent(new Event('click'));
    await Bun.sleep(5);
    const search = body.querySelector('.resume-panel-search');
    search.value = 'docs';
    search.dispatchEvent(new Event('input'));
    const titles = body.querySelectorAll('.resume-item-title').map(node => node.textContent);
    expect(titles).toEqual(['Tulis dokumentasi']);
    search.value = 'tidak ada';
    search.dispatchEvent(new Event('input'));
    expect(body.querySelector('.resume-panel-list').textContent).toContain('Tidak ada sesi yang cocok.');
  } finally {
    globalThis.document = original;
  }
}));

test('switching the agent while the panel is open reloads its sessions for the new agent', () => withDOM(async root => {
  const body = new (root.constructor)();
  const asked = [];
  const { pill } = setup(undefined, {
    listSessions: async agent => {
      asked.push(agent);
      return agent === 'codex' ? [{ id: 'x', agent: 'codex', title: 'Sesi Codex', cwd: '/work/c', updatedAt: NOW, messageCount: 1 }] : ITEMS;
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
    expect(body.querySelectorAll('.resume-item-title').map(node => node.textContent)).toEqual(['Sesi Codex']);
  } finally {
    globalThis.document = original;
  }
}));
