// Shared MCP JSON-RPC parsing. Everything a server sends is untrusted and checked before use.
import { isRecord, type Loose } from '../untrusted.js';

export const LATEST_PROTOCOL = '2025-11-25';
/** Versions with the lifecycle and transports this client implements. */
export const SUPPORTED_PROTOCOLS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
export const APPS_EXTENSION = 'io.modelcontextprotocol/ui';
export const APP_MIME = 'text/html;profile=mcp-app';
export const MESSAGE_LIMIT = 8 * 1024 * 1024;

export type McpErrorCode = 'TIMEOUT' | 'CANCELLED' | 'CLOSED' | 'SESSION_EXPIRED' | 'TRUNCATED' | 'PROTOCOL' | 'HTTP' | 'RPC';

/** User-safe message and optional upstream JSON-RPC code. */
export class McpError extends Error {
  constructor(readonly code: McpErrorCode, message: string, readonly rpcCode?: number) {
    super(message);
    this.name = 'McpError';
  }
}

export interface RpcMessage {
  jsonrpc: '2.0';
  id?: number;
  method: string;
  params?: unknown;
}

/** One transport connection. `send` resolves with the matching reply, or undefined for notifications. */
export interface McpTransport {
  send: (message: RpcMessage, signal?: AbortSignal) => Promise<Loose | undefined>;
  setVersion: (version: string) => void;
  onNotification: (listener: (message: Loose) => void) => void;
  onClose: (listener: (error: McpError) => void) => void;
  close: () => void;
}

export function parseMessage(text: string): Loose | null {
  try {
    const value: unknown = JSON.parse(text);
    return isRecord(value) ? value : null;
  } catch { return null; }
}

export const isReply = (message: Loose, id: unknown) => message.id === id && message.method === undefined
  && ('result' in message || 'error' in message);

export function rpcFailure(error: unknown): McpError {
  const record: Loose = isRecord(error) ? error : {};
  const code = typeof record.code === 'number' ? record.code : -32603;
  return new McpError('RPC', `Server MCP menolak permintaan (${code}).`, code);
}

/** Collect the data payloads of complete SSE events. A trailing event without its blank line is incomplete. */
export function sseReader() {
  let buffer = '';
  let data: string[] = [];
  return {
    push(chunk: string): string[] {
      buffer += chunk;
      const events: string[] = [];
      for (;;) {
        const match = /\r\n|\n|\r(?!$)/.exec(buffer);
        if (!match) return events;
        const line = buffer.slice(0, match.index);
        buffer = buffer.slice(match.index + match[0].length);
        if (line === '') {
          if (data.length) events.push(data.join('\n'));
          data = [];
        } else if (line.startsWith('data:')) data.push(line.slice(line[5] === ' ' ? 6 : 5));
      }
    },
  };
}
