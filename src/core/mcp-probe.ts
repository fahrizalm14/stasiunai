// Probe a user-confirmed endpoint. Only initialize and tools/list are sent, never tools/call.
import type { Platform } from '../platform/contract.js';
import { endpoint, type McpServer, type McpTurnServer, validateServer } from './chat-extensions.js';

/** Server shape used by the probe; HTTP servers carry their headers separately from the validated config. */
type ProbeServer = McpServer & { headers?: Record<string, string> };

/** Loosely typed JSON-RPC object. Every field is checked before use. */
type Loose = Record<string, unknown>;

interface RpcMessage {
  jsonrpc: '2.0';
  id?: number;
  method: string;
  params?: unknown;
}

interface Pending {
  id: number;
  resolve: (reply: Loose | undefined) => void;
  reject: (error: Error) => void;
}

interface Client {
  send: (message: RpcMessage) => Promise<Loose | undefined>;
  close: () => void;
}

export interface ProbeTool {
  name: string;
  description: string;
}

const protocolVersion = '2025-06-18';
const failure = () => new Error('Server MCP tidak menjawab dengan benar. Periksa alamat, program, dan izin.');
const limit = 1024 * 1024;

function asRecord(value: unknown): Loose | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Loose : null;
}

function stdio(platform: Platform, server: ProbeServer, cwd: string): Client {
  // validateServer -> commandArgs has already checked that every stdio argument is a string.
  const handle = platform.proc.spawn(server.target, server.args as string[], { cwd });
  let buffer = '';
  let pending: Pending | null = null;
  let ended = false;
  function fail() {
    ended = true;
    pending?.reject(failure());
  }
  handle.onExit(fail);
  handle.onError(fail);
  handle.onOutput('stdout', chunk => {
    buffer += chunk;
    if (buffer.length > limit) return fail();
    const lines = buffer.split('\n');
    buffer = lines.pop() ?? '';
    for (const line of lines) {
      if (!line.trim()) continue;
      let data: unknown;
      try { data = JSON.parse(line); } catch { return fail(); }
      const reply = asRecord(data);
      if (pending && reply && reply.id === pending.id && !reply.method) pending.resolve(reply);
    }
  });
  return {
    send(message) {
      if (ended) throw failure();
      const line = JSON.stringify(message) + '\n';
      const { id } = message;
      if (!id) return handle.write(line).then(() => undefined);
      return new Promise<Loose | undefined>((resolve, reject) => {
        pending = { id, resolve, reject };
        void handle.write(line).catch(fail);
      }).finally(() => { pending = null; });
    },
    close() { fail(); void handle.kill('SIGTERM').catch(() => {}); },
  };
}

function http(platform: Platform, server: ProbeServer, cwd: string): Client {
  let session: string | undefined;
  let version = protocolVersion;
  let closed = false;
  return {
    async send(message) {
      if (closed) throw failure();
      const args = ['-q', '--silent', '--fail', '--include', '--max-time', '8', '--max-filesize', String(limit),
        '--proto', '=http,https', '-H', 'Content-Type: application/json', '-H', 'Accept: application/json, text/event-stream'];
      const headersIn = Object.entries(server.headers ?? {});
      // Keep the authenticated URL and header values off the curl command line.
      let input = JSON.stringify(message);
      args.push('--globoff');
      if (headersIn.length || server.target.includes('?')) {
        args.push('--config', '-');
        input = [
          'url = ' + JSON.stringify(server.target),
          ...headersIn.map(([k, v]) => 'header = ' + JSON.stringify(k + ': ' + v)),
          'data-binary = ' + JSON.stringify(input),
        ].join('\n') + '\n';
      }
      if (session) args.push('-H', 'Mcp-Session-Id: ' + session);
      if (message.method !== 'initialize') args.push('-H', 'MCP-Protocol-Version: ' + version);
      if (!args.includes('--config')) args.push('--data-binary', '@-', '--', server.target);
      const result = await platform.proc.run('/usr/bin/curl', args, { cwd, input, timeout: 9500 });
      if (result.code !== 0 || result.truncated) throw failure();
      const [headers, ...parts] = result.stdout.split(/\r?\n\r?\n/);
      if (!/^HTTP\/\S+ 2\d\d/.test(headers)) throw failure();
      if (!message.id) return undefined;
      const body = parts.join('\n\n');
      const lines = /content-type:\s*text\/event-stream/i.test(headers)
        ? body.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5)) : [body];
      for (const line of lines) {
        let data: unknown;
        try { data = JSON.parse(line); } catch { continue; }
        const reply = asRecord(data);
        if (!reply || reply.id !== message.id || reply.method) continue;
        if (message.method === 'initialize') {
          session = headers.match(/^mcp-session-id:[ \t]*([!-~]{1,512})\r?$/im)?.[1];
          const negotiated = asRecord(reply.result)?.protocolVersion;
          if (typeof negotiated === 'string' && /^\d{4}-\d\d-\d\d$/.test(negotiated)) version = negotiated;
        }
        return reply;
      }
      throw failure();
    },
    close() { closed = true; },
  };
}

/**
 * Connect to a confirmed MCP server and list its tool names (or names with descriptions when `details` is set).
 * Only initialize, the initialized notification, and tools/list are sent.
 */
export function probeMcp(
  platform: Platform,
  config: McpTurnServer,
  cwd: string,
  options: { details: true },
): Promise<ProbeTool[]>;
export function probeMcp(
  platform: Platform,
  config: McpTurnServer,
  cwd: string,
  options?: { details?: false },
): Promise<string[]>;
export async function probeMcp(
  platform: Platform,
  config: McpTurnServer,
  cwd: string,
  { details = false }: { details?: boolean } = {},
): Promise<string[] | ProbeTool[]> {
  const server: ProbeServer = validateServer(config);
  if (!server.target.startsWith('/')) {
    const { url, headers } = endpoint(config);
    server.target = url;
    server.headers = headers;
  }
  const client = (server.target.startsWith('/') ? stdio : http)(platform, server, cwd);
  let timer: ReturnType<typeof setTimeout> | undefined;
  async function inspect(): Promise<string[] | ProbeTool[]> {
    let id = 0;
    const call = async (method: string, params: unknown): Promise<Loose> => {
      const reply = await client.send({ jsonrpc: '2.0', id: ++id, method, params });
      const result = asRecord(reply?.result);
      if (!result || reply?.error) throw failure();
      return result;
    };
    const init = await call('initialize', { protocolVersion, capabilities: {}, clientInfo: { name: 'StasiunAI', version: '1' } });
    if (!init.protocolVersion) throw failure();
    await client.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    const names = new Map<string, string>();
    if (!asRecord(init.capabilities)?.tools) return [];
    let cursor: unknown;
    for (let page = 0; page < 10; page++) {
      const result = await call('tools/list', cursor ? { cursor } : {});
      if (!Array.isArray(result.tools)) throw failure();
      const tools: unknown[] = result.tools;
      for (const tool of tools) {
        const record = asRecord(tool);
        const name = record?.name;
        if (typeof name === 'string') names.set(name.slice(0, 128),
          typeof record?.description === 'string' ? record.description.slice(0, 512) : '');
      }
      cursor = result.nextCursor;
      if (!cursor) {
        const sorted = [...names.keys()].sort();
        return details ? sorted.map(name => ({ name, description: names.get(name) ?? '' })) : sorted;
      }
      if (typeof cursor !== 'string' || cursor.length > 2048) throw failure();
    }
    throw new Error('Daftar alat melampaui batas 10 halaman.');
  }
  try {
    return await Promise.race([inspect(), new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('Waktu pemeriksaan MCP habis.')), 20000);
    })]);
  } finally {
    clearTimeout(timer);
    client.close();
  }
}
