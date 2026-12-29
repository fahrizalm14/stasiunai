import { expect, test } from 'bun:test';
import type { AgentBrowserPlatform } from '../../src/platform/agent-browser.js';
import { createNodePlatform } from '../../src/platform/node.js';
import { createAgentBrowserControls, type AgentBrowserTurn } from '../../src/ui/agent-browser.js';
import { createBrowserTab } from '../../src/ui/panel-browser.js';
import { fakeAgentBrowser } from '../fixtures/agent-browser.js';
import { withRelayPipes } from '../fixtures/mcp-apps/relay-platform.js';
import { mockExecResult } from '../platform/mock.js';
import { waitFor, withDOM, type TestElement } from './dom-fixture.js';

const LOCAL = 'http://localhost:3000/';
const until = (ready: () => unknown) => waitFor(() => Boolean(ready()), true);

/** Talks to a turn's server the way a CLI does: JSON lines through the command from its MCP settings. */
function connect(platform: AgentBrowserPlatform, turn: AgentBrowserTurn) {
  const pending = new Map<number, (message: { result: unknown }) => void>();
  const child = platform.proc.spawn(turn.server.target, turn.server.args);
  let buffer = '';
  child.onOutput('stdout', data => {
    buffer += data;
    const lines = buffer.split('\n');
    buffer = lines.pop() ?? '';
    for (const line of lines) if (line) { const message = JSON.parse(line); pending.get(message.id)?.(message); }
  });
  let id = 0;
  const request = (method: string, params: object) => new Promise<{ result: unknown }>(resolve => {
    pending.set(id += 1, resolve);
    void child.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
  return {
    start: () => request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'cli', version: '1' } }),
    call: async (name: string, args: object = {}) => JSON.stringify((await request('tools/call', { name, arguments: args })).result),
  };
}

function withControls(run: (ctx: ReturnType<typeof mount>) => Promise<void>) {
  return withDOM(async root => {
    window.innerWidth = 1200;
    const ctx = mount(root);
    try { await run(ctx); } finally { ctx.tab.onHide(); }
  }, { requestAnimationFrame: () => 0, cancelAnimationFrame: () => {} });
}

function mount(root: TestElement) {
  const native = fakeAgentBrowser();
  const node = createNodePlatform();
  // The socket is simulated, so its folder is never created.
  const platform: AgentBrowserPlatform = {
    ...withRelayPipes({ ...node, proc: { ...node.proc, run: async command => mockExecResult({ stdout: command.endsWith('printenv') ? '/tmp\n' : '' }) } }),
    browser: native.browser, agentBrowser: native.agentBrowser,
  };
  const chatA = { title: 'Chat A' };
  const chatB = { title: 'Chat B' };
  const state = { active: chatA, toasts: [] as string[], shown: 0, activityChanges: 0 };
  const getOwnHref = () => 'http://localhost:1420/';
  const controls = createAgentBrowserControls({
    getPlatform: () => platform, getActiveConversation: () => state.active, getOwnHref,
    getPanel: () => ({ agentPage: conv => tab.agentPage(conv), showBrowser: () => { state.shown += 1; } }),
    toast: message => { state.toasts.push(message); },
    onActivityChange: () => { state.activityChanges += 1; },
  });
  const view = document.createElement('div');
  root.append(view);
  const tab = createBrowserTab(view, {
    getOwnHref, getBrowser: () => native.browser, agentBar: controls.bar, beforeOpen: controls.beforeOpen,
  });
  tab.onShow();
  const activate = (conv: typeof chatA) => { state.active = conv; tab.setConversation(conv); controls.render(); };
  activate(chatA);
  const banner = (role: string) => {
    const row = [...controls.bar.children].find(item => item.getAttribute('role') === role);
    if (!row) throw new Error(`Missing banner ${role}`);
    return row as HTMLElement;
  };
  const press = (label: string) => {
    const button = [...controls.bar.querySelectorAll('button')].find(item => item.textContent?.includes(label));
    if (!button) throw new Error(`Missing button ${label}`);
    button.dispatchEvent(new Event('click'));
  };
  async function turn(conv: typeof chatA) {
    const attached = await controls.attach(conv);
    if (!attached) throw new Error('Expected the Browser to be attached');
    const client = connect(platform, attached);
    await client.start();
    return { ...client, close: attached.close };
  }
  return { native, controls, tab, state, chatA, chatB, activate, banner, press, turn };
}

test('the bar appears with the first use, and Ambil alih ends the access', () => withControls(async ctx => {
  const { native, controls, chatA, state, press, banner, turn } = ctx;
  const agent = await turn(chatA);
  expect(controls.bar.hidden).toBe(true);
  expect(await agent.call('browser_open', { url: LOCAL })).toContain('Opened.');
  expect(banner('status').hidden).toBe(false);
  expect(banner('status').textContent).toContain('Agen memakai Browser');
  expect(state.shown).toBe(1);
  press('Ambil alih');
  expect(controls.bar.hidden).toBe(true);
  await until(() => native.granted.size === 0);
  expect(await agent.call('browser_read')).toContain('took over');
  await agent.close();
}));

test('an outside site waits for the user, and the choice is kept for that chat only', () => withControls(async ctx => {
  const { native, chatA, chatB, activate, banner, press, turn } = ctx;
  const first = await turn(chatA);
  const opening = first.call('browser_open', { url: 'https://example.com/' });
  await until(() => !banner('alert').hidden);
  expect(banner('alert').textContent).toContain('https://example.com');
  expect(native.views.size).toBe(0);
  press('Izinkan');
  expect(await opening).toContain('Opened.');
  await first.close();
  expect(native.granted.size).toBe(0);

  const later = await turn(chatA);
  expect(await later.call('browser_open', { url: 'https://example.com/' })).toContain('Opened.');
  activate(chatB);
  const other = await turn(chatB);
  const asking = other.call('browser_open', { url: 'https://example.com/' });
  await until(() => !banner('alert').hidden);
  press('Tolak');
  expect(await asking).toContain('refused access');
  await later.close();
  await other.close();
}));

test('agents of two chats use separate pages, and a background question waits for its chat', () => withControls(async ctx => {
  const { native, controls, tab, state, chatA, chatB, activate, banner, press, turn } = ctx;
  const a = await turn(chatA);
  const b = await turn(chatB);
  await a.call('browser_open', { url: LOCAL });
  expect(await b.call('browser_read')).toContain('Call browser_open first');
  await b.call('browser_open', { url: 'http://localhost:4000/' });
  const [idA, idB] = [tab.agentPage(chatA).id, tab.agentPage(chatB).id];
  expect(idA).not.toBe(idB);
  expect(native.views.get(idA)?.url).toBe(LOCAL);
  expect(native.views.get(idB)?.url).toBe('http://localhost:4000/');

  const asking = b.call('browser_open', { url: 'https://example.com/' });
  await until(() => state.toasts.length === 1);
  expect(state.toasts[0]).toContain('Chat B');
  expect(banner('alert').hidden).toBe(true);
  activate(chatB);
  expect(banner('alert').hidden).toBe(false);
  // Taking over one chat leaves the other one alone.
  press('Ambil alih');
  expect(await asking).toContain('took over');
  await until(() => !native.granted.has(idB));
  expect(native.granted.has(idA)).toBe(true);
  await Promise.all([a.close(), b.close()]);
  expect(controls.bar.hidden).toBe(true);
}));

test('an outside page the user opens loads only after the agent lost its access', () => withControls(async ctx => {
  const { native, tab, chatA, turn } = ctx;
  const agent = await turn(chatA);
  await agent.call('browser_open', { url: LOCAL });
  native.calls.length = 0;
  tab.open('http://localhost:5000/');
  expect(native.granted.size).toBe(1);
  tab.open('https://bank.test/');
  await until(() => native.calls.some(call => call.includes('bank.test')));
  const id = tab.agentPage(chatA).id;
  expect(native.calls.indexOf(`allow:${id}:none`)).toBeGreaterThan(-1);
  expect(native.calls.indexOf(`allow:${id}:none`)).toBeLessThan(native.calls.indexOf(`navigate:${id}:https://bank.test/`));
  expect(await agent.call('browser_read')).toContain('took over');
  await agent.close();
}));

test('errors for a prompt come only from a loaded local page', () => withControls(async ctx => {
  const { native, controls, tab, chatA } = ctx;
  expect(await controls.pageErrors(chatA)).toBeNull();
  native.page.console = { entries: [{ kind: 'error', message: 'x is not defined', count: 1 }], dropped: 0 };
  tab.open(LOCAL);
  await until(() => native.views.size === 1);
  expect(await controls.pageErrors(chatA)).toEqual({ url: LOCAL, errors: '[error] x is not defined' });
  tab.open('https://bank.test/');
  await until(() => native.calls.some(call => call.includes('bank.test')));
  expect(await controls.pageErrors(chatA)).toBeNull();
}));

test('panel opens on every browser_open including background chats when entered, and not on read', () => withControls(async ctx => {
  const { controls, state, chatA, chatB, activate, turn } = ctx;
  const a = await turn(chatA);
  await a.call('browser_open', { url: LOCAL });
  expect(state.shown).toBe(1);
  await a.call('browser_read');
  expect(state.shown).toBe(1);
  // Opening again in the same turn re-opens the panel (e.g. after user closed it).
  await a.call('browser_open', { url: 'http://localhost:4000/' });
  expect(state.shown).toBe(2);

  // Background chat marks itself active and opens the panel when selected.
  const b = await turn(chatB);
  expect(controls.isUsingBrowser(chatB)).toBe(false);
  await b.call('browser_open', { url: LOCAL });
  expect(state.shown).toBe(2);
  expect(controls.isUsingBrowser(chatB)).toBe(true);
  activate(chatB);
  expect(state.shown).toBe(3);

  await Promise.all([a.close(), b.close()]);
  expect(controls.isUsingBrowser(chatB)).toBe(false);
}));

test('tabs are isolated across chats and Ambil alih revokes all agent tabs in that chat', () => withControls(async ctx => {
  const { native, tab, chatA, chatB, press, turn } = ctx;
  const a = await turn(chatA);
  const b = await turn(chatB);
  await a.call('browser_open', { url: LOCAL });
  const tabA1 = tab.agentPage(chatA).id;
  await a.call('browser_tab_new', { url: 'http://localhost:4000/' });
  const tabA2 = tab.agentPage(chatA).id;
  expect(tabA2).not.toBe(tabA1);

  await b.call('browser_open', { url: LOCAL });
  const tabB1 = tab.agentPage(chatB).id;
  expect(await b.call('browser_tab_select', { id: tabA1 })).toContain('not found');

  press('Ambil alih');
  await until(() => !native.granted.has(tabA1) && !native.granted.has(tabA2));
  expect(native.granted.has(tabB1)).toBe(true);
  await Promise.all([a.close(), b.close()]);
}));
