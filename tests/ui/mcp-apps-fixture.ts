// Drives the interactive view UI without a browser: iframes get a fake window that behaves like the sandbox proxy.
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { SettingsRepo } from '../../src/core/chat-extensions.js';
import { catalog, type McpItem } from '../../src/core/extensions.js';
import { createMcpHub, type McpHub } from '../../src/core/mcp/hub.js';
import type { ConnectorScope } from '../../src/core/mcp/connectors.js';
import { installPackage, stagePackage } from '../../src/core/mcpb/install.js';
import { isRecord, type Loose } from '../../src/core/untrusted.js';
import type { Platform } from '../../src/platform/contract.js';
import { createNodePlatform } from '../../src/platform/node.js';
import { createAppAccess } from '../../src/ui/mcp-app/access.js';
import { createAppsTab } from '../../src/ui/panel-apps.js';
import { testPackage } from '../fixtures/mcp-apps/package.js';
import { withRelayPipes } from '../fixtures/mcp-apps/relay-platform.js';
import { must } from '../platform/mock.js';
import { type TestElement, withDOM } from './dom-fixture.js';

export interface FakeView {
  frame: TestElement;
  sent: Loose[];
  /** Send one message as the view and resolve with the host's reply when it has an ID. */
  request: (method: string, params?: Loose) => Promise<Loose>;
  notify: (method: string, params?: Loose) => void;
  start: () => Promise<void>;
}

export const settle = () => new Promise(resolve => setTimeout(resolve, 5));

export async function until<T>(read: () => T | null | undefined | false): Promise<T> {
  const deadline = Date.now() + 5_000;
  for (;;) {
    const value = read();
    if (value) return value;
    if (Date.now() > deadline) throw new Error('Timed out waiting for the UI.');
    await settle();
  }
}

export async function withViews(task: (root: TestElement, views: FakeView[]) => Promise<void>): Promise<void> {
  const views: FakeView[] = [];
  await withDOM(async root => {
    const create = document.createElement.bind(document);
    document.createElement = ((tag: string) => {
      const el = create(tag) as unknown as TestElement;
      if (tag === 'iframe') views.push(fakeView(el));
      return el;
    }) as typeof document.createElement;
    await task(root, views);
  }, { location: { origin: 'http://localhost' } });
}

function fakeView(frame: TestElement): FakeView {
  const sent: Loose[] = [];
  const own = { postMessage(message: unknown) { if (isRecord(message)) sent.push(structuredClone(message)); } };
  Object.defineProperty(frame, 'contentWindow', { value: own });
  let ids = 0;
  const post = (data: Loose) => window.dispatchEvent(Object.assign(new Event('message'), { data, source: own, origin: 'null' }));
  const notify = (method: string, params: Loose = {}) => { post({ jsonrpc: '2.0', method, params }); };
  const request = async (method: string, params: Loose = {}) => {
    const id = ++ids;
    post({ jsonrpc: '2.0', id, method, params });
    return until(() => sent.find(message => message.id === id && !message.method));
  };
  return {
    frame, sent, notify, request,
    async start() {
      await until(() => frame.srcdoc);
      notify('ui/notifications/sandbox-proxy-ready');
      await request('ui/initialize', { protocolVersion: '2026-01-26' });
      notify('ui/notifications/initialized');
    },
  };
}

export interface AppsSetup {
  platform: Platform;
  hub: McpHub;
  scope: ConnectorScope;
  counts: () => Record<string, number>;
  preset: { value: string };
  connector: () => Promise<McpItem>;
  access: ReturnType<typeof createAppAccess>;
  tab: () => ReturnType<typeof createAppsTab>;
  view: TestElement;
}

/** A local MCPB fixture, installed with the same workflow used by the Plugin dialog. */
export async function withApps(task: (setup: AppsSetup, views: FakeView[]) => Promise<void>): Promise<void> {
  const home = mkdtempSync('/tmp/sai-ui-');
  const log = home + '/calls.jsonl';
  const platform = withRelayPipes(createNodePlatform());
  platform.fs.home = async () => home;
  const hub = createMcpHub(platform, { home });
  Object.assign(platform, { mcp: hub });
  const settings = new Map<string, unknown>();
  const repo: SettingsRepo = {
    getSetting: async (key, fallback) => (settings.has(key) ? settings.get(key) : fallback),
    setSetting: async (key, value) => { settings.set(key, value); },
  };
  const scope: ConnectorScope = { platform, repo, folder: home, chatId: 'chat-1' };
  const load = () => catalog(platform, repo, home, 'chat-1', 'MCP');
  const connector = async () => must((await load()).items.find((item): item is McpItem => item.kind === 'MCP'), 'connector');
  const counts = () => {
    const tally: Record<string, number> = {};
    const lines = existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').filter(Boolean) : [];
    for (const line of lines) {
      const { id } = JSON.parse(line) as { id: string };
      tally[id] = (tally[id] ?? 0) + 1;
    }
    return tally;
  };
  try {
    const file = home + '/uji.mcpb';
    writeFileSync(file, await testPackage({ name: 'uji' }));
    const location = must((await load()).scopes[0], 'package scope');
    const staged = await stagePackage(platform, location.base, file);
    await installPackage({ platform, repo, hub, scope: location }, staged, { log });
    await withViews(async (root, views) => {
      const preset = { value: 'ask' };
      let tab: ReturnType<typeof createAppsTab> | null = null;
      const access = createAppAccess({ scope: () => scope, preset: () => preset.value, openLink: () => {}, dock: () => tab?.dock ?? null });
      await task({
        platform, hub, scope, counts, preset, connector, access, view: root,
        tab: () => (tab ??= createAppsTab(root, { ...access.tab, show: () => {}, onCountChange: () => {} })),
      }, views);
    });
  } finally {
    await hub.dispose();
    rmSync(home, { recursive: true, force: true });
  }
}
