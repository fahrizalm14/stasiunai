// Connects one agent turn to the app-owned MCP sessions: the CLI talks to a relay, and every finished
// call that has a view is matched to the call the relay really executed. Nothing is called twice.
import type { Platform } from '../../platform/contract.js';
import type { McpTurnServer } from '../chat-extensions.js';
import type { AgentEvent, AppSnapshot, StepEvent } from '../types.js';
import { createMcpHub, type McpHub } from './hub.js';
import { McpError } from './protocol.js';
import { saveSnapshot, toolTitle } from './snapshot.js';

const FINISH_WAIT = 10_000;
const local = new WeakMap<object, McpHub>();

/** The session host owns the hub. Hosts without one get a hub that lives with the page. */
export function mcpHubFor(platform: Platform): McpHub {
  const shared = (platform as { mcp?: McpHub }).mcp;
  if (shared) return shared;
  let hub = local.get(platform);
  if (!hub) local.set(platform, hub = createMcpHub(platform));
  return hub;
}

export interface TurnServers { servers: McpTurnServer[]; notes: string[] }

/** Replace every server by its relay. A failed relay falls back to the direct connection without a view. */
export async function relayServers(hub: McpHub, servers: McpTurnServer[], owner: string, cwd: string): Promise<TurnServers> {
  const notes: string[] = [];
  const prepared = await Promise.all(servers.map(async (server): Promise<McpTurnServer | null> => {
    if (!server.enabled) return server;
    try {
      const relay = await hub.relay({ owner, cwd, server });
      return { name: server.name, target: relay.command, args: relay.args, enabled: true };
    } catch {
      // Authentication and package configuration stay in the session host.
      if (server.env || server.query || Object.keys(server.headers ?? {}).length) {
        notes.push(`Konektor ${server.name} tidak dapat dijalankan untuk giliran ini.`);
        return null;
      }
      notes.push(`Tampilan interaktif ${server.name} tidak tersedia; alatnya tetap berjalan sebagai teks.`);
      return server;
    }
  }));
  return { servers: prepared.filter(server => server !== null), notes };
}

export interface ViewContext {
  platform: Platform;
  hub: McpHub;
  owner: string;
  /** Stable ID of the turn; a reattached turn replays the same steps under the same ID. */
  turn: string;
  finishWait?: number;
}

async function snapshotOf(context: ViewContext, event: StepEvent): Promise<AppSnapshot | null> {
  const call = event.mcp;
  if (!call || !event.key) return null;
  try {
    const found = await context.hub.claim({
      owner: context.owner, server: call.server, key: `${context.turn}:${event.key}`, tool: call.tool, args: call.args,
      ...(call.callId ? { callId: call.callId } : {}),
    });
    return found && await saveSnapshot(context.platform, found);
  } catch (error) {
    return { server: call.server, tool: call.tool, title: toolTitle({ name: call.tool }),
      error: error instanceof McpError ? error.message : 'Tampilan aplikasi tidak dapat disiapkan.' };
  }
}

/** Pass events through and update a finished MCP step, by its own key, once its view is ready. */
export async function* withAppViews(stream: AsyncIterable<AgentEvent>, context: ViewContext): AsyncGenerator<AgentEvent> {
  const iterator = stream[Symbol.asyncIterator]();
  const pending = new Set<Promise<'view'>>();
  const ready: StepEvent[] = [];
  const claimed = new Set<string>();
  const track = (event: StepEvent) => {
    const work: Promise<'view'> = snapshotOf(context, event).then(app => {
      pending.delete(work);
      const { mcp: _, ...step } = event;
      if (app) ready.push({ ...step, app });
      return 'view' as const;
    });
    pending.add(work);
  };
  let next = iterator.next();
  try {
    for (;;) {
      while (ready.length) yield ready.shift()!;
      const event = await Promise.race([next, ...pending]);
      if (event === 'view') continue;
      if (event.done) return;
      const value = event.value;
      if (value.type === 'done') {
        if (pending.size) await Promise.race([Promise.all(pending), new Promise(resolve => setTimeout(resolve, context.finishWait ?? FINISH_WAIT))]);
        // A view may have become ready in the same tick as `done`; it still belongs before it.
        while (ready.length) yield ready.shift()!;
      }
      if (value.type === 'step' && value.mcp) {
        const { mcp, ...step } = value;
        yield step;
        if (value.state === 'done' && value.key && !claimed.has(value.key)) {
          claimed.add(value.key);
          track({ ...step, mcp });
        }
      } else yield value;
      next = iterator.next();
    }
  } finally {
    await iterator.return?.();
  }
}
