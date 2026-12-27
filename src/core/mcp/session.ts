// Interactive MCP session: lifecycle, paging, tool calls and resources over either transport.
// The connection check in mcp-probe.ts stays separate and never executes tools.
import type { Platform } from '../../platform/contract.js';
import { asList, isRecord, type Loose, str } from '../untrusted.js';
import { httpTransport, type HttpServer } from './http.js';
import {
  APP_MIME, APPS_EXTENSION, LATEST_PROTOCOL, McpError, type McpTransport, rpcFailure, SUPPORTED_PROTOCOLS,
} from './protocol.js';
import { stdioTransport, type StdioServer } from './stdio.js';

export type McpEndpoint = StdioServer | HttpServer;

/** A tool exactly as the server describes it; `name` is the only field checked here. */
export type McpTool = Loose & { name: string };

export interface McpSessionOptions {
  platform: Platform;
  server: McpEndpoint;
  cwd: string;
  /** Advertise MCP Apps only when the renderer can actually show them. */
  apps?: boolean;
  timeoutMs?: number;
}

export interface RequestOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface McpSession {
  info: () => Loose;
  listTools: (options?: RequestOptions) => Promise<McpTool[]>;
  callTool: (name: string, args: Loose, options?: RequestOptions & { meta?: Loose }) => Promise<Loose>;
  readResource: (uri: string, options?: RequestOptions) => Promise<Loose>;
  request: (method: string, params: unknown, options?: RequestOptions) => Promise<Loose>;
  onNotification: (listener: (message: Loose) => void) => void;
  onClose: (listener: (error: McpError) => void) => void;
  close: () => void;
}

const MAX_PAGES = 20;
const MAX_TOOLS = 500;

export async function openMcpSession({ platform, server, cwd, apps = false, timeoutMs = 60_000 }: McpSessionOptions): Promise<McpSession> {
  const transport: McpTransport = 'url' in server
    ? httpTransport(platform, server, cwd, Math.ceil(timeoutMs / 1000) + 5)
    : stdioTransport(platform, server, cwd);
  let nextId = 0;
  let info: Loose = {};
  let renewal: Promise<void> | null = null;

  async function exchange(method: string, params: unknown, { signal, timeoutMs: wait = timeoutMs }: RequestOptions = {}): Promise<Loose> {
    const id = ++nextId;
    const stop = new AbortController();
    let expired = false;
    const abort = () => stop.abort();
    if (signal?.aborted) abort();
    signal?.addEventListener('abort', abort, { once: true });
    const timer = setTimeout(() => { expired = true; stop.abort(); }, wait);
    try {
      const reply = await transport.send({ jsonrpc: '2.0', id, method, params }, stop.signal);
      if (!reply) throw new McpError('PROTOCOL', 'Server MCP tidak menjawab.');
      if (reply.error !== undefined) throw rpcFailure(reply.error);
      if (!isRecord(reply.result)) throw new McpError('PROTOCOL', 'Jawaban server MCP tidak valid.');
      return reply.result;
    } catch (error) {
      if (stop.signal.aborted && method !== 'initialize') {
        void transport.send({ jsonrpc: '2.0', method: 'notifications/cancelled',
          params: { requestId: id, reason: expired ? 'timeout' : 'cancelled' } }).catch(() => {});
      }
      if (expired) throw new McpError('TIMEOUT', 'Server MCP terlalu lama menjawab.');
      throw error;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
    }
  }

  async function initialize() {
    const result = await exchange('initialize', {
      protocolVersion: LATEST_PROTOCOL,
      capabilities: apps ? { extensions: { [APPS_EXTENSION]: { mimeTypes: [APP_MIME] } } } : {},
      clientInfo: { name: 'StasiunAI', version: '1' },
    }, { timeoutMs: Math.min(timeoutMs, 30_000) });
    const version = str(result.protocolVersion);
    if (!SUPPORTED_PROTOCOLS.includes(version)) throw new McpError('PROTOCOL', 'Versi protokol server MCP tidak didukung.');
    transport.setVersion(version);
    info = result;
    await transport.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  }

  async function request(method: string, params: unknown, options?: RequestOptions): Promise<Loose> {
    if (renewal) await renewal;
    try {
      return await exchange(method, params, options);
    } catch (error) {
      if (!(error instanceof McpError) || error.code !== 'SESSION_EXPIRED') throw error;
      // Open a fresh session but leave the failed action to the user: it may already have run.
      renewal ??= initialize().finally(() => { renewal = null; });
      await renewal;
      throw new McpError('SESSION_EXPIRED', 'Sesi MCP kedaluwarsa dan sudah diperbarui. Tindakan tidak diulang otomatis.');
    }
  }

  try {
    await initialize();
  } catch (error) {
    transport.close();
    throw error;
  }

  return {
    info: () => info,
    async listTools(options) {
      if (!isRecord(info.capabilities) || !info.capabilities.tools) return [];
      const tools = new Map<string, McpTool>();
      const seen = new Set<string>();
      let cursor = '';
      for (let page = 0; page < MAX_PAGES; page++) {
        const result = await request('tools/list', cursor ? { cursor } : {}, options);
        if (!Array.isArray(result.tools)) throw new McpError('PROTOCOL', 'Daftar alat server MCP tidak valid.');
        for (const tool of asList(result.tools)) {
          if (isRecord(tool) && typeof tool.name === 'string' && tool.name) tools.set(tool.name, { ...tool, name: tool.name });
        }
        if (tools.size > MAX_TOOLS) throw new McpError('PROTOCOL', 'Daftar alat server MCP terlalu panjang.');
        cursor = str(result.nextCursor);
        if (!cursor) return [...tools.values()];
        if (seen.has(cursor)) throw new McpError('PROTOCOL', 'Halaman daftar alat server MCP berulang.');
        seen.add(cursor);
      }
      throw new McpError('PROTOCOL', 'Daftar alat server MCP terlalu panjang.');
    },
    callTool: (name, args, { meta, ...options } = {}) =>
      request('tools/call', { name, arguments: args, ...(meta ? { _meta: meta } : {}) }, options),
    readResource: (uri, options) => request('resources/read', { uri }, options),
    request,
    onNotification: transport.onNotification,
    onClose: transport.onClose,
    close: transport.close,
  };
}
