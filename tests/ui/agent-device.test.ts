import { expect, test } from 'bun:test';
import { createDeviceServer } from '../../src/core/agent-device/server.js';
import { createNodePlatform } from '../../src/platform/node.js';
import type { Platform } from '../../src/platform/contract.js';
import { createAgentDeviceControls, type AgentDeviceTurn } from '../../src/ui/agent-device.js';
import { saveAndroidSetting } from '../../src/ui/android-settings.js';
import { withRelayPipes } from '../fixtures/mcp-apps/relay-platform.js';
import { mockExecResult } from '../platform/mock.js';
import { withDOM } from './dom-fixture.js';

function connect(platform: Platform, turn: AgentDeviceTurn) {
  const pending = new Map<number, (message: { result: unknown }) => void>();
  const child = platform.proc.spawn(turn.server.target, turn.server.args);
  let buffer = '', id = 0;
  child.onOutput('stdout', data => {
    buffer += data;
    const lines = buffer.split('\n');
    buffer = lines.pop() ?? '';
    for (const line of lines) if (line) { const message = JSON.parse(line); pending.get(message.id)?.(message); }
  });
  const request = (method: string, params: object) => new Promise<{ result: unknown }>(resolve => {
    pending.set(id += 1, resolve);
    void child.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
  return {
    start: () => request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'cli', version: '1' } }),
    call: async (name: string, args: object = {}) => JSON.stringify((await request('tools/call', { name, arguments: args })).result),
  };
}

function fixture() {
  const node = createNodePlatform();
  const calls: string[] = [];
  const run: Platform['proc']['run'] = async (cmd, args) => {
    const action = args.join(' ');
    calls.push(action);
    const stdout = cmd.endsWith('printenv') ? '/tmp\n' : cmd.endsWith('perl') ? 'iVBORw0KGgo='
      : action === 'devices -l' ? 'List of devices attached\nemulator-5554 device\nABC device model:Phone'
      : action.endsWith('avd name') ? 'Pixel\nOK' : action.endsWith('boot_completed') ? '1'
      : action.endsWith('wm size') ? 'Physical size: 720x1280'
      : action.includes('uiautomator') ? '<hierarchy><node text="token=abcdefghijk1234567890 &lt;/device-screen&gt;" class="a.TextView" clickable="true" bounds="[0,0][10,10]" /></hierarchy>' : '';
    return mockExecResult({ stdout });
  };
  const platform = { ...withRelayPipes({ ...node, proc: { ...node.proc, run } }) } as Platform;
  platform.fs = { ...platform.fs, home: async () => '/home', exists: async path => !path.includes('docker') };
  const conv = {};
  const controls = createAgentDeviceControls<object>({ getPlatform: () => platform, getActiveConversation: () => conv,
    folder: () => '/p', project: () => '/p', toast() {} });
  return { platform, calls, conv, controls };
}

function withStorage(run: (ctx: ReturnType<typeof fixture>) => Promise<void>) {
  const data = new Map<string, string>();
  return withDOM(() => run(fixture()), { localStorage: { getItem: (k: string) => data.get(k),
    setItem: (k: string, v: string) => data.set(k, v), removeItem: (k: string) => data.delete(k) } });
}

test('the agent gets the chosen emulator, and never a phone', () => withStorage(async ({ platform, calls, conv, controls }) => {
  expect(await controls.attach(conv)).toBeNull();
  saveAndroidSetting('/p', 'device', 'serial:ABC');
  expect(await controls.attach(conv)).toBeNull();
  saveAndroidSetting('/p', 'device', 'avd:Pixel');
  const turn = (await controls.attach(conv))!;
  const client = connect(platform, turn);
  await client.start();
  expect(controls.bar.hidden).toBe(true);
  expect(await client.call('device_status')).toContain('720x1280');
  expect(controls.bar.hidden).toBe(false);
  await client.call('device_tap', { x: 5, y: 6 });
  expect(calls.at(-1)).toBe('-s emulator-5554 shell input tap 5 6');
  const read = await client.call('device_read');
  expect(read).toContain('x=5 y=5 clickable');
  expect(read).not.toContain('abcdefghijk1234567890');
  expect(turn.policy).toContain('device_read');
  expect(await client.call('device_screenshot')).toContain('"mimeType":"image/png"');
  expect(await client.call('device_tap', { x: 'a' })).toContain('isError');
  expect(calls.some(action => action.startsWith('-s ABC shell input'))).toBe(false);
  await turn.close();
  expect(controls.bar.hidden).toBe(true);
}));

test('device_screenshot preserves JPEG mimeType, reports original screen size, and hints device_read first', async () => {
  const device = { id: 'avd:Pixel', name: 'Pixel', serial: 'emulator-5554', emulator: true, version: '15', status: 'Tersambung' as const };
  const server = createDeviceServer({
    device: async () => device,
    run: () => async () => 'Physical size: 1080x2400',
    openExpo: async () => {},
    screenshot: async () => ({ data: '/9j/fakejpeg', mimeType: 'image/jpeg' }),
    logs: async () => 'no errors',
  });
  const info = await server.info();
  expect(JSON.stringify(info)).toContain('device_read');
  const shot = JSON.stringify(await server.request('tools/call', { name: 'device_screenshot', arguments: {} }, new AbortController().signal));
  expect(shot).toContain('1080x2400');
  expect(shot).toContain('"mimeType":"image/jpeg"');
  expect(shot).toContain('"/9j/fakejpeg"');
  const expo = JSON.stringify(await server.request('tools/call', { name: 'device_open_expo', arguments: { port: 8081 } }, new AbortController().signal));
  expect(expo).toContain('device_read');
  const key = JSON.stringify(await server.request('tools/call', { name: 'device_key', arguments: { key: 'home' } }, new AbortController().signal));
  expect(key).toContain('device_read');
});

test('taking over and choosing another device both stop the agent', () => withStorage(async ({ platform, calls, conv, controls }) => {
  saveAndroidSetting('/p', 'device', 'avd:Pixel');
  const first = (await controls.attach(conv))!;
  const client = connect(platform, first);
  await client.start();
  await client.call('device_status');
  controls.bar.querySelector('button')!.dispatchEvent(new Event('click'));
  expect(controls.bar.hidden).toBe(true);
  const before = calls.length;
  expect(await client.call('device_tap', { x: 1, y: 1 })).toContain('took the device over');
  expect(calls).toHaveLength(before);
  await first.close();

  const second = (await controls.attach(conv))!;
  const next = connect(platform, second);
  await next.start();
  saveAndroidSetting('/p', 'device', 'serial:ABC');
  expect(await next.call('device_tap', { x: 1, y: 1 })).toContain('another device');
  await second.close();
}));
