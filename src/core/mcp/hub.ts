// Owner of every interactive MCP session. It lives with the agent processes, so a reloaded UI keeps its
// sessions. Each chat, project and connector gets its own session; views only reach their own session.
import type { Platform } from '../../platform/contract.js';
import { endpoint, type McpTurnServer, validateServer } from '../chat-extensions.js';
import { isRecord, type Loose } from '../untrusted.js';
import { type AppResource, appResourceUri, parseAppResource, toolVisibleTo } from './apps.js';
import { McpError } from './protocol.js';
import { createRelay, type Relay, relayDirectory } from './relay.js';
import { type McpSession, type McpTool, openMcpSession } from './session.js';

/** One user-approved connector as used by a chat or a shortcut. */
export interface HubConnector {
  /** Isolation scope: the chat ID, or the shortcut's own ID. */
  owner: string;
  cwd: string;
  server: McpTurnServer;
}

export interface HubRelay { command: string; args: string[] }
export interface HubSession { session: string; tools: McpTool[] }

export interface HubClaim {
  owner: string;
  server: string;
  /** Stable step identity within the turn; the same key always returns the same call. */
  key: string;
  tool: string;
  args: Loose;
  /** Agent-side call ID, when the CLI forwards one in `_meta`. */
  callId?: string;
}

/** One executed call that has a view. */
export interface HubCall {
  /** Name of the connector that really ran the call. */
  server: string;
  connectorId?: string;
  session: string;
  tool: McpTool;
  args: Loose;
  result: Loose;
  resource: AppResource;
}

export interface McpHub {
  relay: (connector: HubConnector) => Promise<HubRelay>;
  open: (connector: HubConnector) => Promise<HubSession>;
  claim: (claim: HubClaim) => Promise<HubCall | null>;
  /** `app` calls come from a view and are limited to app-visible tools. */
  call: (session: string, tool: string, args: Loose, from: 'app' | 'host') => Promise<Loose>;
  view: (session: string, uri: string) => Promise<AppResource>;
  read: (session: string, uri: string) => Promise<Loose>;
  tools: (session: string) => Promise<McpTool[]>;
  touch: (session: string) => Promise<boolean>;
  close: (session: string) => Promise<void>;
  /** End sessions of a connector that was disabled, changed or removed. Null means any target; an owner limits it to one chat. */
  revoke: (name: string, target: string | null, owner?: string | null, connectorId?: string) => Promise<void>;
  dispose: () => void;
}

interface Upstream { id: string; session: McpSession; tools: Promise<McpTool[]> | null; views: Map<string, Promise<AppResource>> }
interface Recorded { server: string; connectorId?: string; upstream: Upstream; tool: McpTool; args: string; input: Loose; result: Loose; callId?: string; key?: string }
interface Entry {
  id: string; connector: HubConnector; upstream: Promise<Upstream> | null; current: Upstream | null;
  relay: Relay | null; agents: number; busy: number; calls: Recorded[]; used: number; timer: ReturnType<typeof setTimeout> | null;
}

const CALL_TIMEOUT = 10 * 60_000;
const LIST_TIMEOUT = 30_000;
const VIEW_TIMEOUT = 60_000;
const MAX_CALLS = 64;
const RESULT_LIMIT = 1024 * 1024;
const FORWARDED = /^(?:resources\/(?:list|read|templates\/list)|prompts\/(?:list|get)|completion\/complete|logging\/setLevel)$/;

/** JSON with sorted keys, so equal arguments compare equal whatever order a CLI prints them in. */
export function canonical(value: unknown): string {
  return JSON.stringify(value, (_, item: unknown) => isRecord(item)
    ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => (a < b ? -1 : 1))) : item) ?? 'null';
}

async function digest(text: string): Promise<string> {
  const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
  return [...bytes.slice(0, 10)].map(byte => byte.toString(16).padStart(2, '0')).join('');
}

function forwardedCallId(params: Loose): string | undefined {
  const meta: Loose = isRecord(params._meta) ? params._meta : {};
  for (const key of ['claudecode/toolUseId', 'callId', 'toolCallId']) {
    if (typeof meta[key] === 'string') return meta[key];
  }
  return undefined;
}

export function createMcpHub(platform: Platform, { idleMs = 15 * 60_000, home }: { idleMs?: number; home?: string } = {}): McpHub {
  const entries = new Map<string, Entry>();
  let directory: Promise<string> | null = null;
  const ended = () => new McpError('CLOSED', 'Sesi aplikasi sudah berakhir. Buka lagi dari pintasan atau minta agen menampilkannya.');

  async function entryFor(connector: HubConnector): Promise<Entry> {
    if (!connector.owner || !connector.cwd.startsWith('/')) throw new Error('Pemilik sesi MCP tidak valid.');
    const valid = { ...connector.server, ...validateServer(connector.server) };
    if (!valid.enabled) throw new Error('Konektor MCP tidak aktif.');
    const { url, headers } = endpoint(valid);
    const id = await digest(canonical([connector.owner, connector.cwd, valid.connectorId, valid.name, url, valid.args, headers, valid.env ?? {}]));
    let entry = entries.get(id);
    if (!entry) {
      entry = { id, connector: { ...connector, server: valid }, upstream: null, current: null, relay: null, agents: 0, busy: 0, calls: [], used: 0, timer: null };
      entries.set(id, entry);
    }
    use(entry);
    return entry;
  }
  function use(entry: Entry) {
    if (entries.get(entry.id) !== entry) return;
    entry.used = Date.now();
    if (entry.timer) return;
    const check = () => {
      entry.timer = null;
      const left = entry.used + idleMs - Date.now();
      if (entry.agents === 0 && entry.busy === 0 && left <= 0) return drop(entry);
      schedule(Math.max(left, 1000));
    };
    const schedule = (ms: number) => {
      entry.timer = setTimeout(check, ms);
      (entry.timer as { unref?: () => void }).unref?.();
    };
    schedule(idleMs);
  }
  /** A session never counts as idle while it is still working on a request. */
  async function working<T>(entry: Entry, work: () => Promise<T>): Promise<T> {
    entry.busy++;
    try { return await work(); } finally { entry.busy--; use(entry); }
  }
  function drop(entry: Entry) {
    if (entry.timer) clearTimeout(entry.timer);
    entries.delete(entry.id);
    entry.relay?.close();
    entry.current?.session.close();
    // A session still being opened is closed as soon as it exists.
    void entry.upstream?.then(item => item.session.close(), () => {});
  }

  function connect(entry: Entry): Promise<Upstream> {
    if (entries.get(entry.id) !== entry) return Promise.reject(ended());
    entry.upstream ??= (async () => {
      const { server, cwd } = entry.connector;
      const target = endpoint(server);
      const session = await openMcpSession({
        platform, cwd, apps: true, timeoutMs: CALL_TIMEOUT,
        server: server.target.startsWith('/')
          ? { command: server.target, args: server.args.map(String), ...(server.env ? { env: server.env } : {}) } : target,
      });
      if (entries.get(entry.id) !== entry) {
        session.close();
        throw ended();
      }
      const upstream: Upstream = { id: crypto.randomUUID(), session, tools: null, views: new Map() };
      entry.current = upstream;
      session.onNotification(message => {
        if (message.method === 'notifications/tools/list_changed') upstream.tools = null;
        if (message.method === 'notifications/resources/list_changed') upstream.views.clear();
        entry.relay?.notify(message);
      });
      session.onClose(() => {
        if (entry.current === upstream) { entry.current = null; entry.upstream = null; }
      });
      return upstream;
    })().catch(error => { entry.upstream = null; throw error; });
    return entry.upstream;
  }
  function toolsOf(upstream: Upstream): Promise<McpTool[]> {
    upstream.tools ??= upstream.session.listTools({ timeoutMs: LIST_TIMEOUT }).catch(error => { upstream.tools = null; throw error; });
    return upstream.tools;
  }
  async function findTool(upstream: Upstream, name: string): Promise<McpTool | undefined> {
    return (await toolsOf(upstream)).find(tool => tool.name === name);
  }
  function viewOf(upstream: Upstream, uri: string): Promise<AppResource> {
    let view = upstream.views.get(uri);
    if (!view) {
      view = upstream.session.readResource(uri, { timeoutMs: VIEW_TIMEOUT }).then(result => parseAppResource(uri, result));
      upstream.views.set(uri, view);
      view.catch(() => upstream.views.delete(uri));
    }
    return view;
  }
  function live(session: string): { entry: Entry; upstream: Upstream } {
    for (const entry of entries.values()) {
      if (entry.current?.id !== session) continue;
      use(entry);
      return { entry, upstream: entry.current };
    }
    throw ended();
  }

  async function agentRequest(entry: Entry, method: string, params: Loose, signal: AbortSignal): Promise<Loose> {
    const upstream = await connect(entry);
    if (method === 'tools/list') return { tools: (await toolsOf(upstream)).filter(tool => toolVisibleTo(tool, 'model')) };
    if (method !== 'tools/call') {
      if (!FORWARDED.test(method)) throw new McpError('RPC', 'Metode tidak didukung.', -32601);
      return upstream.session.request(method, params, { signal, timeoutMs: VIEW_TIMEOUT });
    }
    const tool = await findTool(upstream, String(params.name));
    if (!tool || !toolVisibleTo(tool, 'model')) throw new McpError('RPC', 'Alat tidak tersedia.', -32602);
    const result = await upstream.session.request('tools/call', params, { signal });
    if (appResourceUri(tool) && JSON.stringify(result).length <= RESULT_LIMIT) {
      const input = isRecord(params.arguments) ? params.arguments : {};
      const { name, connectorId } = entry.connector.server;
      entry.calls.push({ server: name, connectorId, upstream, tool, input, args: canonical(input), result, callId: forwardedCallId(params) });
      if (entry.calls.length > MAX_CALLS) entry.calls.shift();
    }
    return result;
  }

  return {
    async relay(connector) {
      const entry = await entryFor(connector);
      if (!entry.relay) {
        const dir = await (directory ??= relayDirectory(platform, home).catch(error => { directory = null; throw error; }));
        if (entries.get(entry.id) !== entry) throw ended();
        entry.relay ??= createRelay(platform, dir, entry.id, {
          info: () => working(entry, async () => agentInfo((await connect(entry)).session.info())),
          request: (method, params, signal) => working(entry, () => agentRequest(entry, method, params, signal)),
          connections: count => { entry.agents = count; use(entry); },
        });
      }
      await entry.relay.ready();
      return { command: entry.relay.command, args: entry.relay.args };
    },
    async open(connector) {
      const entry = await entryFor(connector);
      return working(entry, async () => {
        const upstream = await connect(entry);
        return { session: upstream.id, tools: await toolsOf(upstream) };
      });
    },
    async claim({ owner, server, key, tool, args, callId }) {
      const calls = [...entries.values()].filter(entry => entry.connector.owner === owner)
        // Claude Code reports the joined name, so compare that form before resolving a call ID.
        .flatMap(entry => entry.calls.filter(item => `${item.server}__${item.tool.name}` === `${server}__${tool}`));
      const input = canonical(args);
      const exact = calls.filter(item => !item.key && callId !== undefined && item.callId === callId);
      // Match equal calls in their mediated order only within the same tool and connection.
      const matches = exact.length ? exact : calls.filter(item => !item.key
        && (callId === undefined || item.callId === undefined) && item.args === input);
      const first = matches[0];
      const call = calls.find(item => item.key === key) ?? (first && matches.every(item =>
        item.upstream === first.upstream && item.tool.name === first.tool.name) ? first : undefined);
      const uri = call && appResourceUri(call.tool);
      if (!call || !uri) return null;
      call.key = key;
      const resource = await viewOf(call.upstream, uri);
      return { server: call.server, connectorId: call.connectorId, session: call.upstream.id, tool: call.tool, args: call.input, result: call.result, resource };
    },
    async call(session, name, args, from) {
      const { entry, upstream } = live(session);
      const tool = await findTool(upstream, name);
      if (!tool) throw new McpError('RPC', 'Alat sudah tidak tersedia di konektor ini.');
      if (from === 'app' && !toolVisibleTo(tool, 'app')) throw new McpError('RPC', 'Alat ini tidak boleh dipanggil dari tampilan aplikasi.');
      return working(entry, () => upstream.session.callTool(name, args));
    },
    view: async (session, uri) => viewOf(live(session).upstream, uri),
    read: async (session, uri) => live(session).upstream.session.readResource(uri, { timeoutMs: VIEW_TIMEOUT }),
    tools: async session => toolsOf(live(session).upstream),
    async touch(session) {
      try { live(session); return true; } catch { return false; }
    },
    async close(session) {
      for (const entry of entries.values()) if (entry.current?.id === session) return drop(entry);
    },
    async revoke(name, target, owner = null, connectorId) {
      for (const entry of [...entries.values()]) {
        const { server, owner: held } = entry.connector;
        if (server.name === name && (target === null || server.target === target) && (owner === null || held === owner)
          && (connectorId === undefined || server.connectorId === connectorId)) drop(entry);
      }
    },
    dispose() { for (const entry of [...entries.values()]) drop(entry); },
  };
}

/** Advertise to the agent only what the relay forwards. */
function agentInfo(info: Loose): Loose {
  const capabilities: Loose = {};
  const offered: Loose = isRecord(info.capabilities) ? info.capabilities : {};
  for (const name of ['tools', 'resources', 'prompts', 'completions', 'logging']) {
    const value = offered[name];
    if (isRecord(value)) capabilities[name] = value.listChanged === true ? { listChanged: true } : {};
  }
  return { capabilities, serverInfo: info.serverInfo, ...(typeof info.instructions === 'string' ? { instructions: info.instructions } : {}) };
}
