// Interactive MCP sessions over the session host RPC. Every argument from the UI page is checked again here.
import type { McpTurnServer } from '../core/chat-extensions.js';
import type { HubConnector, McpHub } from '../core/mcp/hub.js';
import { isRecord, requireString, requireStringArray, rpcError, type RpcMethods } from './rpc.js';

const METHODS = ['relay', 'open', 'claim', 'call', 'view', 'read', 'tools', 'touch', 'close', 'revoke'] as const;
type Method = typeof METHODS[number];
type Remote = (...args: unknown[]) => Promise<unknown>;

const invalid = (label: string) => rpcError('EINVAL', `${label} tidak valid.`);

function record(value: unknown, label: string): Record<string, unknown> {
  if (!isRecord(value)) throw invalid(label);
  return value;
}

function texts(value: unknown, label: string): Record<string, string> {
  const entries = Object.entries(record(value, label));
  if (!entries.every(([, item]) => typeof item === 'string')) throw invalid(label);
  return Object.fromEntries(entries) as Record<string, string>;
}

function connector(value: unknown): HubConnector {
  const input = record(value, 'Konektor MCP');
  const server = record(input.server, 'Server MCP');
  return {
    owner: requireString(input.owner, 'Pemilik sesi MCP'),
    cwd: requireString(input.cwd, 'Folder MCP'),
    server: {
      name: requireString(server.name, 'Nama server MCP'),
      target: requireString(server.target, 'Alamat server MCP'),
      args: serverArgs(server.args),
      enabled: server.enabled === true,
      ...(server.connectorId === undefined ? {} : { connectorId: requireString(server.connectorId, 'Identitas konektor MCP') }),
      ...(server.headers === undefined ? {} : { headers: texts(server.headers, 'Header MCP') }),
      ...(server.query === undefined ? {} : { query: requireString(server.query, 'Parameter MCP') }),
      ...(server.env === undefined ? {} : { env: texts(server.env, 'Lingkungan MCP') }),
    },
  };
}

function serverArgs(value: unknown): McpTurnServer['args'] {
  if (!Array.isArray(value)) throw invalid('Argumen MCP');
  return value.every(item => typeof item === 'string')
    ? requireStringArray(value, 'Argumen MCP') : value as McpTurnServer['args'];
}

export function mcpMethods(hub: McpHub): RpcMethods {
  const session = (value: unknown) => requireString(value, 'Sesi MCP');
  return {
    'mcp.relay': (_, value) => hub.relay(connector(value)),
    'mcp.open': (_, value) => hub.open(connector(value)),
    'mcp.claim': (_, value) => {
      const claim = record(value, 'Panggilan MCP');
      return hub.claim({
        owner: requireString(claim.owner, 'Pemilik sesi MCP'),
        server: requireString(claim.server, 'Server MCP'),
        key: requireString(claim.key, 'Langkah MCP'),
        tool: requireString(claim.tool, 'Alat MCP'),
        args: record(claim.args, 'Masukan alat'),
        ...(claim.callId === undefined ? {} : { callId: requireString(claim.callId, 'ID panggilan') }),
      });
    },
    'mcp.call': (_, id, tool, args, from) => {
      if (from !== 'app' && from !== 'host') throw invalid('Asal panggilan');
      return hub.call(session(id), requireString(tool, 'Alat MCP'), record(args, 'Masukan alat'), from);
    },
    'mcp.view': (_, id, uri) => hub.view(session(id), requireString(uri, 'Alamat tampilan')),
    'mcp.read': (_, id, uri) => hub.read(session(id), requireString(uri, 'Alamat sumber')),
    'mcp.tools': (_, id) => hub.tools(session(id)),
    'mcp.touch': (_, id) => hub.touch(session(id)),
    'mcp.close': (_, id) => hub.close(session(id)),
    'mcp.revoke': (_, name, target, owner, connectorId) => hub.revoke(requireString(name, 'Nama server MCP'),
      target === null ? null : requireString(target, 'Alamat server MCP'), owner == null ? null : requireString(owner, 'Pemilik sesi MCP'),
      connectorId === undefined ? undefined : requireString(connectorId, 'Identitas konektor MCP')),
  };
}

/** UI side of the same methods. The sessions belong to the host, so the page cannot dispose them. */
export function mcpClient(remote: (method: Method) => Remote): McpHub {
  const methods = Object.fromEntries(METHODS.map(method => [method, (...args: unknown[]) => remote(method)(...args)]));
  return { ...methods, dispose() {} } as unknown as McpHub;
}
