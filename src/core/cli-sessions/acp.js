// Client for `agy acp`, the Agent Client Protocol server in Antigravity CLI (JSON-RPC 2.0 over stdio).
// Sessions are listed and replayed through it. No prompt is sent, so no model turn runs.
// Verified locally: initialize, then session/list (filtered by cwd), then session/load (history replay).

import { acpReplayMessages, cleanText } from './parse.js';

const LIST_TIMEOUT_MS = 15_000;
const LOAD_TIMEOUT_MS = 60_000;
const AGY_RELATIVE_PATH = '.local/bin/agy';

/** @typedef {import('../../platform/contract.js').Platform} Platform */

/**
 * Start `agy acp` and return a small JSON-RPC client. Call `close()` when done.
 * @param {Platform} platform
 */
export async function openAcp(platform) {
  const home = await platform.fs.home();
  const handle = platform.proc.spawn(`${home}/${AGY_RELATIVE_PATH}`, ['acp'], {});
  let nextId = 1;
  let buffer = '';
  /** @type {Map<number, { resolve: (msg: any) => void, reject: (error: Error) => void }>} */
  const pending = new Map();
  /** @type {any[]} */
  let updates = [];

  function failAll(message) {
    for (const waiter of pending.values()) waiter.reject(new Error(message));
    pending.clear();
  }

  handle.onOutput('stdout', chunk => {
    buffer += String(chunk);
    let at;
    while ((at = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, at).trim();
      buffer = buffer.slice(at + 1);
      if (!line) continue;
      let message;
      try { message = JSON.parse(line); } catch { continue; }
      if (message.method === 'session/update') {
        updates.push(message.params?.update);
        continue;
      }
      const waiter = message.id != null ? pending.get(message.id) : undefined;
      if (!waiter) continue;
      pending.delete(message.id);
      waiter.resolve(message);
    }
  });
  handle.onExit(() => failAll('agy acp berhenti sebelum menjawab.'));
  handle.onError(error => failAll(error?.message || 'agy acp gagal dijalankan.'));

  /**
   * @param {string} method @param {object} params @param {number} timeoutMs
   * @returns {Promise<any>} the `result`, or throws with the JSON-RPC error message
   */
  function request(method, params, timeoutMs = LIST_TIMEOUT_MS) {
    const id = nextId++;
    const reply = new Promise((resolve, reject) => {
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
      if (message.error) throw new Error(cleanText(message.error.message, 200) || `${method} gagal.`);
      return message.result;
    });
  }

  return {
    request,
    /** Forget the replay collected so far, so a later load only sees its own history. */
    resetUpdates() { updates = []; },
    /** @returns {any[]} */
    updates: () => updates,
    close() {
      void handle.kill('SIGTERM').catch(() => {});
    },
  };
}

/**
 * Sessions of one folder, as reported by the agent itself.
 * @param {Platform} platform
 * @param {{ folder: string, limit: number, exclude: Set<string> }} options
 */
export async function listAgySessions(platform, { folder, limit, exclude }) {
  const acp = await openAcp(platform);
  try {
    await acp.request('initialize', { protocolVersion: 1, clientCapabilities: {} });
    const result = await acp.request('session/list', { cwd: folder });
    return (result?.sessions ?? [])
      .filter(session => typeof session?.sessionId === 'string' && session.cwd === folder && !exclude.has(session.sessionId))
      .slice(0, limit)
      .map(session => ({
        id: session.sessionId,
        agent: 'agy',
        title: cleanText(session.title, 80).replace(/\s+/g, ' ').trim(),
        cwd: session.cwd,
        updatedAt: Date.parse(session.updatedAt) || 0,
        messageCount: 0,
        path: '',
      }));
  } finally {
    acp.close();
  }
}

/**
 * Replay one session's history through `session/load`. The replay is local; no prompt is sent.
 * @param {Platform} platform @param {{ id: string, cwd: string }} session
 */
export async function replayAgySession(platform, { id, cwd }) {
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
