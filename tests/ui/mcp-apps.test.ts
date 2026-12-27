import { expect, test } from 'bun:test';
import { endConnector } from '../../src/core/mcp/connectors.js';
import { mcpServerOf } from '../../src/core/extensions.js';
import { createMcpHub } from '../../src/core/mcp/hub.js';
import { saveSnapshot } from '../../src/core/mcp/snapshot.js';
import { openMcpSession } from '../../src/core/mcp/session.js';
import type { AppSnapshot } from '../../src/core/types.js';
import { field } from '../../src/core/untrusted.js';
import { createChatViews } from '../../src/ui/mcp-app/chat-views.js';
import { parseStepsColumn } from '../../src/core/store/json-columns.js';
import { mapStoredMessage } from '../../src/ui/stored-chat.js';
import { storedRow } from './partial-fixtures.js';
import type { AgentStep } from '../../src/ui/state.js';
import { must } from '../platform/mock.js';
import { requireAll, requireElement, requireMatch, type TestElement } from './dom-fixture.js';
import { type AppsSetup, settle, until, withApps } from './mcp-apps-fixture.js';

const press = (root: TestElement, text: string) => requireMatch<TestElement>(root, 'button',
  item => item.textContent.includes(text) || item.getAttribute('aria-label') === text).dispatchEvent(new Event('click'));
const rows = (reply: unknown) => (field(field(field(reply, 'result'), 'structuredContent'), 'rows') as { id: number }[]).map(row => row.id);

/** One call made by an agent through the relay, stored the way a finished step stores it. */
async function agentCall({ platform, hub, scope, connector }: AppsSetup): Promise<AppSnapshot> {
  const item = await connector();
  const server = await mcpServerOf(platform, scope.repo, item);
  const { command, args } = await hub.relay({ owner: 'chat-1', cwd: scope.folder, server });
  const client = await openMcpSession({ platform, server: { command, args }, cwd: scope.folder });
  try {
    await client.callTool('show_rows', { id: 'agent' });
    const call = must(await hub.claim({ owner: 'chat-1', server: 'uji', key: 'turn:1', tool: 'show_rows', args: { id: 'agent' } }), 'call');
    return await saveSnapshot(platform, call);
  } finally { await client.close(); }
}
const step = (app: AppSnapshot): AgentStep => ({ id: 's1', kind: 'tool', label: 'show_rows', status: 'done', app } as unknown as AgentStep);

test('a shortcut opens the table without an agent and view changes never run the tool again', () => withApps(async (setup, views) => {
  const { view, counts } = setup;
  const tab = setup.tab();
  tab.onShow();
  const list = requireElement<TestElement>(view, '.panel-apps-list');
  press(view, 'Tambah pintasan');
  expect(list.hidden).toBe(true);
  press(view, 'Kembali ke daftar');
  expect(list.hidden).toBe(false);
  expect(document.activeElement?.textContent).toContain('Tambah pintasan');
  press(view, 'Tambah pintasan');
  const candidate = await until(() => requireAll<TestElement>(view, '.panel-apps-open').find(item => item.textContent.includes('uji')));
  expect(requireAll(view, '.panel-apps-open')).toHaveLength(2);
  expect(view.textContent).not.toContain('plain_text');
  candidate.dispatchEvent(new Event('click'));
  const saved = await until(() => requireAll<TestElement>(view, '.panel-apps-open').find(item => item.dataset.id));
  expect(document.activeElement).toBe(saved);
  expect(requireAll(view, '.panel-apps-open')).toHaveLength(1);
  expect(counts()).toEqual({});

  saved.dispatchEvent(new Event('click'));
  const form = await until(() => view.querySelector('form'));
  expect(counts()).toEqual({});
  const id = must(requireAll<TestElement>(form, 'input').at(-1), 'id input');
  id.value = 'pintasan';
  id.dispatchEvent(new Event('input'));
  form.dispatchEvent(new Event('submit', { cancelable: true }));
  form.dispatchEvent(new Event('submit', { cancelable: true }));
  const table = await until(() => views[0]);
  await table.start();
  expect(counts()).toEqual({ pintasan: 1 });

  const filtering = table.request('tools/call', { name: 'filter_rows', arguments: { filter: 'kopi' } });
  await until(() => requireElement<TestElement>(view, '.mcp-app-notice').textContent.includes('filter_rows'));
  const details = requireElement<TestElement>(view, '.mcp-app-request');
  expect(requireAll(details, 'code').map(item => item.textContent)).toEqual(['filter_rows', JSON.stringify({ filter: 'kopi' }, null, 2)]);
  const stage = requireElement<TestElement>(view, '.mcp-app-stage');
  const notice = requireElement<TestElement>(stage, '.mcp-app-notice');
  press(stage, 'Layar penuh');
  expect(stage.dataset.placement).toBe('full');
  expect(stage.getAttribute('popover')).toBe('manual');
  press(stage, 'Keluar dari layar penuh');
  expect(stage.dataset.placement).toBe('home');
  expect(stage.getAttribute('popover')).toBeNull();
  expect(requireElement<TestElement>(view, '.panel-apps-slot').contains(stage)).toBe(true);
  expect(notice.hidden).toBe(false);
  press(notice, 'Izinkan');
  expect(rows(await filtering)).toEqual([1]);

  const before = counts();
  expect((await table.request('ui/request-display-mode', { mode: 'fullscreen' })).result).toEqual({ mode: 'fullscreen' });
  expect((await table.request('ui/request-display-mode', { mode: 'pip' })).result).toEqual({ mode: 'fullscreen' });
  expect((await table.request('ui/request-display-mode', { mode: 'inline' })).result).toEqual({ mode: 'inline' });
  expect(views).toHaveLength(1);
  expect(table.frame.isConnected).toBe(true);
  expect(table.sent.filter(item => item.method === 'ui/notifications/tool-input')).toHaveLength(1);
  expect(counts()).toEqual(before);

  press(view, 'Kembali ke daftar');
  expect(document.activeElement?.textContent).toContain('uji');
  await until(() => !table.frame.isConnected);
}), 15_000);

test('a shortcut explains a disabled or missing connector and runs nothing', () => withApps(async ({ view, access, connector, scope, counts, tab: makeTab }) => {
  const candidate = must((await access.tab.candidates()).tools[0], 'candidate');
  await access.tab.add(candidate);
  expect(JSON.stringify(await access.tab.list())).not.toContain('Bearer');
  await (await connector()).toggle(false);
  makeTab().onShow();
  const open = async () => {
    (await until(() => view.querySelector('.panel-apps-open'))).dispatchEvent(new Event('click'));
    return until(() => requireAll<TestElement>(view, '.mcp-app-error').find(item => !item.hidden && item.textContent)?.textContent);
  };
  expect(await open()).toContain('tidak aktif');
  expect(await access.tab.candidates()).toEqual({ connectors: 0, tools: [], errors: [] });
  await scope.repo.setSetting((await connector()).authKey.replace('ext.auth.', 'ext.trust.'), false);
  await expect(access.tab.prepare(candidate)).rejects.toThrow('belum diizinkan');
  await expect(access.tab.prepare({ ...candidate, connector: 'lain' })).rejects.toThrow('sudah dihapus');
  expect(counts()).toEqual({});
}));

test('a shortcut whose tool changed says so', () => withApps(async ({ access, counts }) => {
  const candidate = must((await access.tab.candidates()).tools[0], 'candidate');
  await expect(access.tab.prepare({ ...candidate, tool: 'gone' })).rejects.toThrow('sudah tidak ada');
  await expect(access.tab.prepare({ ...candidate, tool: 'plain_text' })).rejects.toThrow('tidak lagi dapat dibuka');
  expect(counts()).toEqual({});
}));

test('chat view keeps one frame while streaming, filters without a turn, and moves to the panel and back', () => withApps(async (setup, views) => {
  const { access, preset, counts, view, tab } = setup;
  const app = await agentCall(setup);
  preset.value = 'edit';
  tab();
  const chat = createChatViews({ createAppView: access.chatView });
  chat.update([step(app)]);
  chat.update([step({ ...app })]);
  const table = await until(() => views[0]);
  await table.start();
  expect(rows(await table.request('tools/call', { name: 'filter_rows', arguments: { filter: 'solo' } }))).toEqual([2]);
  expect((await table.request('tools/call', { name: 'call_count', arguments: {} })).error).toBeTruthy();

  const stage = requireElement<TestElement>(chat.el, '.mcp-app-stage');
  press(chat.el as unknown as TestElement, 'Buka di panel');
  expect(stage.dataset.placement).toBe('panel');
  // The slot needs a flex parent to fill the panel instead of collapsing to zero height.
  expect(view.className.split(/\s+/)).toContain('panel-tab-view');
  expect(requireElement<TestElement>(view, '.panel-apps-view').hidden).toBe(false);
  tab().onClose();
  expect(stage.dataset.placement).toBe('home');
  expect(requireElement<TestElement>(view, '.panel-apps-view').hidden).toBe(true);
  expect(views).toHaveLength(1);
  // The filter itself is the only other call.
  expect(counts()).toEqual({ agent: 1, default: 1 });
  chat.close();
  await until(() => !table.frame.isConnected);
}));

function reopen(...apps: unknown[]) {
  const steps = parseStepsColumn(JSON.stringify(apps.map((app, index) => ({
    id: String(index), kind: 'tool', title: 'show_rows', state: 'done', app,
  }))));
  return mapStoredMessage(storedRow({ role: 'assistant', status: 'done', steps })).steps ?? [];
}

test('history keeps error cards and ignores invalid view paths and unsafe origins', () => {
  const base = { title: 'Table', server: 'uji', tool: 'show_rows' };
  const error = { ...base, error: 'Tidak tersedia' };
  const steps = reopen(error, { ...base, html: '../file' }, {
    ...base, html: 'a'.repeat(64), csp: { connect: ['https://example.org', 'file:///tmp'], resource: 123 },
  });
  expect(steps.map(step => step.id)).toEqual(['0', '1', '2']);
  expect(steps[0].app).toEqual(error);
  expect(steps[1].app).toBeUndefined();
  expect(steps[2].app?.csp).toEqual({ connect: ['https://example.org'], resource: [] });
});

test('opening history reads the stored view, and calls end safely when the session is gone', () => withApps(async (setup, views) => {
  const { access, platform, scope, counts, preset } = setup;
  const app = await agentCall(setup);
  preset.value = 'edit';
  // A new app run: same files, no running sessions.
  await setup.hub.dispose();
  Object.assign(platform, { mcp: createMcpHub(platform, { home: scope.folder }) });
  const chat = createChatViews({ createAppView: access.chatView });
  const restored = reopen(app);
  expect(restored[0].app).toEqual(app);
  chat.update(restored);
  const table = await until(() => views[0]);
  await table.start();
  await until(() => table.sent.some(item => item.method === 'ui/notifications/tool-result'));
  expect(counts()).toEqual({ agent: 1 });
  expect(JSON.stringify((await table.request('tools/call', { name: 'filter_rows', arguments: {} })).error)).toContain('Sesi aplikasi sudah berakhir');
  expect(counts()).toEqual({ agent: 1 });
  chat.close();
  await until(() => !table.frame.isConnected);
}));

test('revoking the connector rejects the next call of an open view', () => withApps(async (setup, views) => {
  const { access, preset, counts, connector, hub } = setup;
  const app = await agentCall(setup);
  preset.value = 'edit';
  const chat = createChatViews({ createAppView: access.chatView });
  chat.update([step(app)]);
  const table = await until(() => views[0]);
  await table.start();
  const item = await connector();
  await item.toggle(false);
  await endConnector(hub, item);
  expect((await table.request('tools/call', { name: 'filter_rows', arguments: {} })).error).toBeTruthy();
  expect((await table.request('resources/read', { uri: 'ui://stasiun-test/table' })).error).toBeTruthy();
  await item.toggle(true);
  // The old session stays closed even after the connector is allowed again.
  expect((await table.request('tools/call', { name: 'filter_rows', arguments: {} })).error).toBeTruthy();
  expect(counts()).toEqual({ agent: 1 });
  chat.close();
  await until(() => !table.frame.isConnected);
}));

test('a rejected question blocks the call, and a broken view leaves text in the chat', () => withApps(async (setup, views) => {
  const app = await agentCall(setup);
  const chat = createChatViews({ createAppView: setup.access.chatView });
  chat.update([step(app), { ...step({ ...app, html: 'f'.repeat(64) }), id: 's2' }, { ...step({ server: 'uji', tool: 'x', title: 'X', error: 'Rusak.' }), id: 's3' }]);
  const table = await until(() => views[0]);
  await table.start();
  const asked = table.request('tools/call', { name: 'filter_rows', arguments: {} });
  await until(() => requireElement<TestElement>(chat.el, '.mcp-app-notice').children.length);
  const details = requireElement<TestElement>(chat.el, '.mcp-app-request');
  expect(requireAll(details, 'code').map(item => item.textContent)).toEqual(['filter_rows']);
  press(requireElement<TestElement>(chat.el, '.mcp-app-notice'), 'Tolak');
  expect((await asked).error).toBeTruthy();
  await until(() => chat.el.querySelector('.mcp-app-text'));
  expect(requireAll(chat.el, '.mcp-app-error').map(item => item.textContent)).toContain('X: Rusak.');
  expect(views).toHaveLength(1);
  await settle();
  expect(setup.counts()).toEqual({ agent: 1 });
  chat.close();
  await until(() => !table.frame.isConnected);
}));
