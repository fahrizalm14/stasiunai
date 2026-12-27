// MCP stdio transport: one user-approved process, stdout for JSON-RPC and stderr for diagnostics only.
import type { Platform } from '../../platform/contract.js';
import type { Loose } from '../untrusted.js';
import { isReply, McpError, MESSAGE_LIMIT, type McpTransport, parseMessage } from './protocol.js';

export interface StdioServer {
  command: string;
  args: string[];
  env?: Record<string, string>;
}

const STOP_GRACE_MS = 1500;

export function stdioTransport(platform: Platform, server: StdioServer, cwd: string): McpTransport {
  const handle = platform.proc.spawn(server.command, server.args, { cwd, ...(server.env ? { env: server.env } : {}) });
  const pending = new Map<number, { resolve: (reply: Loose) => void; reject: (error: McpError) => void }>();
  const notifications = new Set<(message: Loose) => void>();
  const closers = new Set<(error: McpError) => void>();
  let buffer = '';
  let failure: McpError | null = null;
  let exited = false;

  function fail(error: McpError) {
    if (failure) return;
    failure = error;
    for (const item of pending.values()) item.reject(error);
    pending.clear();
    for (const listener of closers) listener(error);
  }
  function stop() {
    // Closing stdin lets a well-behaved server leave by itself; the signals cover the rest.
    void handle.end().catch(() => {});
    void handle.kill('SIGTERM').catch(() => {});
    const timer = setTimeout(() => { if (!exited) void handle.kill('SIGKILL').catch(() => {}); }, STOP_GRACE_MS);
    (timer as { unref?: () => void }).unref?.();
  }
  handle.onExit(() => { exited = true; fail(new McpError('CLOSED', 'Proses server MCP berhenti.')); });
  handle.onError(() => { exited = true; fail(new McpError('CLOSED', 'Program server MCP tidak bisa dijalankan.')); });
  // Diagnostics may contain secrets, so they are drained and never shown or logged.
  handle.onOutput('stderr', () => {});
  handle.onOutput('stdout', chunk => {
    if (failure) return;
    buffer += chunk;
    const lines = buffer.split('\n');
    buffer = lines.pop() ?? '';
    if (buffer.length > MESSAGE_LIMIT) {
      fail(new McpError('PROTOCOL', 'Jawaban server MCP terlalu besar.'));
      return stop();
    }
    for (const line of lines) {
      if (!line.trim()) continue;
      const message = parseMessage(line);
      if (!message) {
        fail(new McpError('PROTOCOL', 'Server MCP mengirim data yang bukan JSON-RPC.'));
        return stop();
      }
      if (typeof message.method === 'string') {
        if (message.id === undefined) for (const listener of notifications) listener(message);
        else void handle.write(refusal(message)).catch(() => {});
        continue;
      }
      const id = message.id;
      const waiter = typeof id === 'number' ? pending.get(id) : undefined;
      if (!waiter || typeof id !== 'number' || !isReply(message, id)) continue;
      pending.delete(id);
      waiter.resolve(message);
    }
  });

  return {
    async send(message, signal) {
      if (failure) throw failure;
      if (signal?.aborted) throw new McpError('CANCELLED', 'Permintaan MCP dibatalkan.');
      const line = JSON.stringify(message) + '\n';
      const { id } = message;
      if (id === undefined) return handle.write(line).then(() => undefined);
      let abort = () => {};
      try {
        return await new Promise<Loose>((resolve, reject) => {
          pending.set(id, { resolve, reject });
          abort = () => reject(new McpError('CANCELLED', 'Permintaan MCP dibatalkan.'));
          signal?.addEventListener('abort', abort, { once: true });
          handle.write(line).catch(() => reject(new McpError('CLOSED', 'Proses server MCP berhenti.')));
        });
      } finally {
        pending.delete(id);
        signal?.removeEventListener('abort', abort);
      }
    },
    setVersion() {},
    onNotification: listener => { notifications.add(listener); },
    onClose: listener => { if (failure) listener(failure); else closers.add(listener); },
    close() {
      if (!exited) stop();
      fail(new McpError('CLOSED', 'Sesi MCP ditutup.'));
    },
  };
}

/** This client offers no sampling, roots or elicitation, so a server request gets a standard refusal. */
function refusal(message: Loose): string {
  const reply = message.method === 'ping' ? { result: {} } : { error: { code: -32601, message: 'Method not found' } };
  return JSON.stringify({ jsonrpc: '2.0', id: message.id, ...reply }) + '\n';
}
