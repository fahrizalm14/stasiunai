// Client for `agy acp`, the Agent Client Protocol server in Antigravity CLI (JSON-RPC 2.0 over stdio).
// Sessions are listed and replayed through it. No prompt is sent, so no model turn runs.
// Verified locally: initialize, then session/list (filtered by cwd), then session/load (history replay).

import type { Platform } from '../../platform/contract.js';
import { field, isRecord, asList, type Loose } from '../untrusted.js';
import { acpReplayMessages, cleanText, type SessionMessage } from './parse.js';
import { locateCli } from '../agents/cli-locate.js';

const LIST_TIMEOUT_MS = 15_000;
const LOAD_TIMEOUT_MS = 60_000;

/** A JSON-RPC message from the server: either a reply (with `id`) or a notification. */
type JsonRpcMessage = Loose;

interface PendingReply {
  resolve: (message: JsonRpcMessage) => void;
  reject: (error: Error) => void;
}

export interface AcpClient {
  request: (method: string, params: Loose, timeoutMs?: number) => Promise<unknown>;
  /** Forget the replay collected so far, so a later load only sees its own history. */
  resetUpdates: () => void;
  /** The `session/update` payloads received so far, unvalidated. */
  updates: () => unknown[];
  close: () => void;
}

export interface AgySession {
  id: string;
  agent: 'agy';
  title: string;
  cwd: string;
  updatedAt: number;
  messageCount: number;
  path: string;
}

/**
 * Start `agy acp` and return a small JSON-RPC client. Call `close()` when done.
 */
export async function openAcp(platform: Platform): Promise<AcpClient> {
  const { command } = await locateCli(platform, 'agy');
  const handle = platform.proc.spawn(command, ['acp'], {});
  let nextId = 1;
  let buffer = '';
  const pending = new Map<number, PendingReply>();
  let updates: unknown[] = [];

  function failAll(message: string): void {
    for (const waiter of pending.values()) waiter.reject(new Error(message));
    pending.clear();
  }

  handle.onOutput('stdout', chunk => {
    buffer += String(chunk);
    let at: number;
    while ((at = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, at).trim();
      buffer = buffer.slice(at + 1);
      if (!line) continue;
      let message: unknown;
      try { message = JSON.parse(line); } catch { continue; }
      if (!isRecord(message)) continue;
      if (field(message, 'method') === 'session/update') {
        updates.push(field(field(message, 'params'), 'update'));
        continue;
      }
      const id = field(message, 'id');
      const waiter = typeof id === 'number' ? pending.get(id) : undefined;
      if (typeof id !== 'number' || !waiter) continue;
      pending.delete(id);
      waiter.resolve(message);
    }
  });
  handle.onExit(() => failAll('agy acp berhenti sebelum menjawab.'));
  handle.onError(error => failAll(error?.message || 'agy acp gagal dijalankan.'));

  // Resolves with the `result`; rejects with the JSON-RPC error message.
  function request(method: string, params: Loose, timeoutMs = LIST_TIMEOUT_MS): Promise<unknown> {
    const id = nextId++;
    const reply = new Promise<JsonRpcMessage>((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`agy acp tidak menjawab ${method}.`));
      }, timeoutMs);
      pending.set(id, {
        resolve: message => { clearTimeout(timer); resolve(message); },
        reject: error => { clearTimeout(timer); reject(error); },
      });
    });
    void handle.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`).catch(() => failAll('agy acp tidak menerima pesan.'));
    return reply.then(message => {
      const error = field(message, 'error');
      if (error) throw new Error(cleanText(field(error, 'message'), 200) || `${method} gagal.`);
      return field(message, 'result');
    });
  }

  return {
    request,
    resetUpdates() { updates = []; },
    updates: () => updates,
    close() {
      void handle.kill('SIGTERM').catch(() => {});
    },
  };
}

/**
 * Sessions of one folder, as reported by the agent itself.
 */
export async function listAgySessions(
  platform: Platform,
  { folder, limit, exclude }: { folder: string; limit: number; exclude: Set<string> },
): Promise<AgySession[]> {
  const acp = await openAcp(platform);
  try {
    await acp.request('initialize', { protocolVersion: 1, clientCapabilities: {} });
    const result = await acp.request('session/list', { cwd: folder });
    const sessions: AgySession[] = [];
    for (const session of asList(field(result, 'sessions'))) {
      if (sessions.length >= limit) break;
      const id = field(session, 'sessionId');
      if (typeof id !== 'string' || field(session, 'cwd') !== folder || exclude.has(id)) continue;
      sessions.push({
        id,
        agent: 'agy',
        title: cleanText(field(session, 'title'), 80).replace(/\s+/g, ' ').trim(),
        cwd: folder,
        updatedAt: Date.parse(String(field(session, 'updatedAt'))) || 0,
        messageCount: 0,
        path: '',
      });
    }
    return sessions;
  } finally {
    acp.close();
  }
}

/**
 * Replay one session's history through `session/load`. The replay is local; no prompt is sent.
 */
export async function replayAgySession(
  platform: Platform,
  { id, cwd }: { id: string; cwd: string },
): Promise<SessionMessage[]> {
  const acp = await openAcp(platform);
  try {
    await acp.request('initialize', { protocolVersion: 1, clientCapabilities: {} });
    acp.resetUpdates();
    await acp.request('session/load', { sessionId: id, cwd, mcpServers: [] }, LOAD_TIMEOUT_MS);
    return acpReplayMessages(acp.updates());
  } finally {
    acp.close();
  }
}
