import { afterEach, beforeEach, expect, test } from 'bun:test';
import { type AppBridge, type AppBridgeOptions, createAppBridge, ViewError } from '../../src/ui/mcp-app/bridge.js';
import { appPolicy, proxyDocument } from '../../src/ui/mcp-app/proxy.js';
import { isRecord, type Loose } from '../../src/core/untrusted.js';

const previous = Object.getOwnPropertyDescriptor(globalThis, 'window');
let page: EventTarget;
let sent: Loose[];
let bridge: AppBridge | null;
const view = { postMessage(message: unknown) { if (isRecord(message)) sent.push(message); } } as unknown as Window;

beforeEach(() => { page = new EventTarget(); sent = []; bridge = null; Object.defineProperty(globalThis, 'window', { value: page, configurable: true }); });
afterEach(async () => {
  await bridge?.close();
  if (previous) Object.defineProperty(globalThis, 'window', previous); else Reflect.deleteProperty(globalThis, 'window');
});

function receive(data: unknown, from: { source?: unknown, origin?: string } = {}) {
  page.dispatchEvent(Object.assign(new Event('message'), { data, source: view, origin: 'null', ...from }));
}
const rpc = (method: string, params: Loose = {}, id?: number) => ({ jsonrpc: '2.0', method, params, ...(id === undefined ? {} : { id }) });
const reply = (id: number) => sent.find(message => message.id === id);
const methods = () => sent.map(message => message.method).filter(Boolean);
const settle = () => new Promise(resolve => setTimeout(resolve, 5));

function open(changes: Partial<AppBridgeOptions> = {}) {
  const calls: unknown[] = [];
  const failures: string[] = [];
  bridge = createAppBridge({
    source: () => view, html: '<p>app</p>', tool: { name: 'show_rows' }, args: { id: 'a1' }, result: { content: [] },
    context: () => ({ displayMode: 'inline', theme: 'dark' }),
    callTool: async (name, args) => { calls.push([name, args]); return { content: [{ type: 'text', text: 'ok' }] }; },
    readResource: async uri => ({ uri }), openLink: async url => { calls.push(url); },
    requestMode: mode => mode, onSize: height => { calls.push(height); }, onReady: () => {}, onFail: message => { failures.push(message); },
    ...changes,
  });
  return { calls, failures };
}
function start() {
  receive(rpc('ui/notifications/sandbox-proxy-ready'));
  receive(rpc('ui/initialize', { protocolVersion: '2026-01-26', clientInfo: { name: 'x', version: '1' } }, 1));
  receive(rpc('ui/notifications/initialized'));
}

test('the view gets its input and result only after the handshake', async () => {
  open();
  expect(sent).toEqual([]);
  receive(rpc('ui/notifications/initialized'));
  receive(rpc('tools/call', { name: 'filter_rows' }, 9));
  await settle();
  expect(reply(9)?.error).toMatchObject({ code: -32000 });
  receive(rpc('ui/notifications/sandbox-proxy-ready'));
  receive(rpc('ui/notifications/initialized'));
  receive(rpc('ui/initialize', {}, 1));
  await settle();
  expect(methods()).toEqual(['ui/notifications/sandbox-resource-ready']);
  expect(reply(1)?.result).toMatchObject({ protocolVersion: '2026-01-26', hostContext: { displayMode: 'inline', theme: 'dark', availableDisplayModes: ['inline', 'fullscreen'] } });
  receive(rpc('ui/notifications/initialized'));
  receive(rpc('ui/notifications/initialized'));
  expect(methods()).toEqual(['ui/notifications/sandbox-resource-ready', 'ui/notifications/tool-input', 'ui/notifications/tool-result']);
});

test('messages from other windows, origins and malformed messages are ignored', async () => {
  const { calls } = open();
  start();
  await settle();
  const before = sent.length;
  receive(rpc('tools/call', { name: 'filter_rows' }, 2), { source: {} });
  receive(rpc('tools/call', { name: 'filter_rows' }, 3), { origin: 'https://contoh.test' });
  receive({ method: 'tools/call', params: { name: 'filter_rows' }, id: 4 });
  receive('tools/call');
  receive(null);
  receive(rpc('tools/call', { name: 'filter_rows', arguments: { pad: 'x'.repeat(1024 * 1024) } }, 5));
  await settle();
  expect(sent.length).toBe(before);
  expect(calls).toEqual([]);
});

test('requests are validated, answered by id, and unknown methods are refused', async () => {
  const { calls } = open({ requestMode: () => 'inline' });
  start();
  receive(rpc('tools/call', { name: 'filter_rows', arguments: { filter: 'b' } }, 2));
  receive(rpc('tools/call', { name: 7 }, 3));
  receive(rpc('ui/open-link', { url: 'javascript:alert(1)' }, 4));
  receive(rpc('ui/open-link', { url: 'https://contoh.test/a' }, 5));
  receive(rpc('ui/request-display-mode', { mode: 'fullscreen' }, 6));
  receive(rpc('ui/request-display-mode', { mode: 'panel' }, 7));
  receive(rpc('ui/message', { role: 'user' }, 8));
  receive(rpc('ui/notifications/size-changed', { height: 240 }));
  receive(rpc('ui/notifications/size-changed', { height: 'tall' }));
  await settle();
  expect(reply(2)?.result).toEqual({ content: [{ type: 'text', text: 'ok' }] });
  expect(reply(3)?.error).toMatchObject({ code: -32000 });
  expect(reply(4)?.error).toMatchObject({ code: -32000 });
  expect(reply(5)?.result).toEqual({});
  expect(reply(6)?.result).toEqual({ mode: 'inline' });
  expect(reply(7)?.result).toEqual({ mode: 'inline' });
  expect(reply(8)?.error).toMatchObject({ code: -32601 });
  expect(calls).toEqual([['filter_rows', { filter: 'b' }], 'https://contoh.test/a', 240]);
});

test('a refused call reports the reason to the view and keeps it alive', async () => {
  open({ callTool: async () => { throw new ViewError('Izin dicabut.'); } });
  start();
  receive(rpc('tools/call', { name: 'filter_rows' }, 2));
  receive(rpc('ping', {}, 3));
  await settle();
  expect(reply(2)?.error).toEqual({ code: -32000, message: 'Izin dicabut.' });
  expect(reply(3)?.result).toEqual({});
});

test('a view that never starts fails once and stops listening', async () => {
  const { failures } = open({ startTimeout: 5 });
  receive(rpc('ui/notifications/sandbox-proxy-ready'));
  await new Promise(resolve => setTimeout(resolve, 20));
  start();
  expect(failures).toEqual(['Tampilan aplikasi tidak merespons.']);
  expect(methods()).toEqual(['ui/notifications/sandbox-resource-ready']);
});

test('closing asks the view to finish and drops late messages', async () => {
  const { calls } = open();
  start();
  await settle();
  const closed = bridge!.close();
  const request = sent.at(-1)!;
  expect(request.method).toBe('ui/resource-teardown');
  receive({ jsonrpc: '2.0', id: request.id, result: {} });
  await closed;
  receive(rpc('tools/call', { name: 'filter_rows' }, 2));
  await settle();
  expect(calls).toEqual([]);
});

test('the proxy carries a closed policy by default and only names given origins', () => {
  expect(appPolicy({ connect: [], resource: [] })).toContain("connect-src 'none'; frame-src 'none'");
  expect(appPolicy({ connect: ['https://api.contoh.test'], resource: [] })).toContain('connect-src https://api.contoh.test;');
  expect(proxyDocument('http://localhost:5173', { connect: [], resource: [] })).toContain('target = "http://localhost:5173"');
  expect(proxyDocument('null', null)).toContain('target = "*"');
});

test('the view is only switched to display modes it declared', async () => {
  const asked: string[] = [];
  const declared: string[][] = [];
  open({ requestMode: mode => { asked.push(mode); return mode; }, onModes: modes => { declared.push(modes); } });
  receive(rpc('ui/notifications/sandbox-proxy-ready'));
  receive(rpc('ui/initialize', { appCapabilities: { availableDisplayModes: ['inline', 'pip'] } }, 1));
  receive(rpc('ui/notifications/initialized'));
  receive(rpc('ui/request-display-mode', { mode: 'fullscreen' }, 2));
  await settle();
  expect(declared).toEqual([['inline']]);
  expect(reply(2)?.result).toEqual({ mode: 'inline' });
  expect(asked).toEqual([]);
});

test('context updates carry only what changed, including changes made during the handshake', async () => {
  let context: Loose = { displayMode: 'inline', theme: 'dark' };
  const updates = () => sent.filter(message => message.method === 'ui/notifications/host-context-changed').map(message => message.params);
  open({ context: () => context });
  receive(rpc('ui/notifications/sandbox-proxy-ready'));
  receive(rpc('ui/initialize', {}, 1));
  context = { displayMode: 'inline', theme: 'light' };
  bridge?.setContext(context);
  expect(updates()).toEqual([]);
  receive(rpc('ui/notifications/initialized'));
  expect(updates()).toEqual([{ theme: 'light' }]);
  bridge?.setContext(context);
  bridge?.setContext({ displayMode: 'fullscreen', theme: 'light' });
  expect(updates()).toEqual([{ theme: 'light' }, { displayMode: 'fullscreen' }]);
});
