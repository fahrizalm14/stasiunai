// Host-owned persistent process sessions. A session belongs to the host (the dev bridge service or the
// hidden Tauri session page), not to the UI, so a closed or reloaded UI no longer kills it and can attach
// again by turn ID. State lives in memory: if the host itself restarts, sessions are gone and report "missing".

import { lineBuffer, parseRecord } from '../core/agents/common.js';
import { interactiveProcess } from '../core/agents/interactive-process.js';
import { appLog, errorFields } from '../core/log/logger.js';
import { createMcpHub } from '../core/mcp/hub.js';
import type { KillSignal, OutputChannel, Platform, ProcessHandle } from './contract.js';
import { mcpMethods } from './mcp-host.js';
import {
  errorCode, isRecord, optionalKillSignal, requireSafeInt, requireString, requireStringArray, rpcError,
  type RpcMethods, type RpcSend,
} from './rpc.js';
import {
  parseApprovalEvent, parseStartOptions,
  type ApprovalEvent, type SessionError, type SessionMeta, type SessionOutputEvent,
  type SessionPersistence, type SessionSyncEvent,
} from './session-sync.js';

type SessionListener = (event: string, args: unknown[]) => void;
type SyncListener = (event: SessionSyncEvent) => void;

type SessionHandle = ProcessHandle & { interactive?: true };

interface Session {
  id: string;
  handle: SessionHandle;
  write: (data: string) => Promise<void>;
  pid: number | null;
  meta: SessionMeta | null;
  hostPersisted: boolean;
  stopped: boolean;
  events: SessionOutputEvent[];
  bytes: number;
  nextSeq: number;
  dropped: boolean;
  exit: [number | null, string | null] | null;
  error: SessionError | null;
  listeners: Set<SessionListener>;
  timer: ReturnType<typeof setTimeout> | null;
  persistChain: Promise<void>;
}

const DEFAULT_LIMITS = { bufferBytes: 4 * 1024 * 1024, retainMs: 10 * 60_000, maxSessions: 16 };

export function createSessionHost({
  platform,
  limits = {},
  persistence,
}: {
  platform: Platform;
  limits?: Partial<typeof DEFAULT_LIMITS>;
  persistence?: SessionPersistence;
}) {
  const { bufferBytes, retainMs, maxSessions } = { ...DEFAULT_LIMITS, ...limits };
  const sessions = new Map<string, Session>();
  const syncListeners = new Set<SyncListener>();
  const mcp = createMcpHub(platform);

  function emit(session: Session, event: string, args: unknown[]) {
    for (const listener of [...session.listeners]) listener(event, args);
  }

  function broadcast(event: SessionSyncEvent) {
    for (const listener of [...syncListeners]) listener(event);
  }

  function enqueuePersist(session: Session, task: () => void | Promise<void>) {
    // Serialize host persistence per session so events reach SQLite in strict arrival order.
    session.persistChain = session.persistChain.then(task, task).catch(() => {});
  }

  function trim(session: Session) {
    while (session.bytes > bufferBytes && session.events.length > 1) {
      // Pending cards must survive truncation so a reattached UI can still answer.
      const index = session.events.findIndex(item => !item.approvalId);
      if (index < 0) break;
      session.bytes -= session.events.splice(index, 1)[0].data.length;
      session.dropped = true;
    }
  }

  function scheduleRemoval(session: Session) {
    session.timer = setTimeout(() => sessions.delete(session.id), retainMs);
    session.timer.unref?.();
  }

  function get(id: string) {
    const session = sessions.get(String(id));
    if (!session) throw rpcError('ESRCH', 'Sesi tidak ditemukan atau sudah dibersihkan.');
    return session;
  }

  return {
    /**
     * Start one process for a persistent turn ID. A second start for the same ID is rejected, so a
     * reconnecting UI can never spawn the turn twice.
     */
    start(id: string, cmd: string, args: string[], opts: unknown = {}) {
      const key = String(id ?? '').trim();
      if (!key) throw rpcError('EINVAL', 'ID giliran wajib diisi.');
      if (sessions.has(key)) throw rpcError('EEXIST', 'Giliran ini sudah berjalan atau sudah selesai.');
      const running = [...sessions.values()].filter(item => !item.exit && !item.error).length;
      if (running >= maxSessions) throw rpcError('EAGAIN', 'Terlalu banyak sesi yang berjalan.');
      const { interactive, claudeControl, meta, ...spawnOptions } = parseStartOptions(opts);
      const raw = platform.proc.spawn(cmd, args, spawnOptions);
      const handle: SessionHandle = interactive ? interactiveProcess(raw, interactive) : raw;
      const hostPersisted = Boolean(persistence);
      const session: Session = {
        id: key, handle, write: data => handle.write(data), pid: null,
        meta: meta ?? null, hostPersisted, stopped: false,
        events: [], bytes: 0, nextSeq: 0, dropped: false,
        exit: null, error: null, listeners: new Set(), timer: null, persistChain: Promise.resolve(),
      };
      sessions.set(key, session);
      // Metadata only: the program name, never its arguments or output.
      const ref = {
        chatId: session.meta?.conversationId, turnId: session.meta?.assistantMessageId ?? key,
        agent: session.meta?.agent, command: cmd.slice(cmd.lastIndexOf('/') + 1),
      };
      const startedAt = Date.now();
      appLog.info('cli', 'cli-start', ref);
      if (persistence?.onStart) enqueuePersist(session, () => persistence.onStart!(key, session.meta));
      broadcast({ type: 'started', id: key, meta: session.meta });
      void Promise.resolve(handle.pid).then(pid => { session.pid = pid ?? null; }, () => {});
      function publish(channel: OutputChannel, data: string, event: ApprovalEvent | null = null) {
        if (event?.type === 'approval-resolved') {
          const previous = session.events.find(item => item.approvalId === event.id);
          if (previous) {
            session.bytes -= previous.data.length;
            previous.data = '';
            delete previous.approvalId;
          }
        }
        const seq = session.nextSeq++;
        const row: SessionOutputEvent = { seq, channel, data };
        if (event?.type === 'approval' && typeof event.id === 'string') row.approvalId = event.id;
        session.events.push(row);
        session.bytes += data.length;
        trim(session);
        if (persistence?.onEvent) enqueuePersist(session, () => persistence.onEvent!(key, { ...row }));
        if (event?.type === 'approval' && typeof event.id === 'string') {
          broadcast({ type: 'approval', id: key, approvalId: event.id });
        } else if (event?.type === 'approval-resolved' && typeof event.id === 'string') {
          broadcast({ type: 'approval-resolved', id: key, approvalId: event.id });
        }
        emit(session, channel, [data, seq]);
      }
      const lines = claudeControl ? lineBuffer() : null;
      function claudeLine(line: string) {
        const record = parseRecord(line);
        const id = record?.request_id;
        const type = record?.type === 'control_request' ? 'approval'
          : record?.type === 'control_cancel_request' ? 'approval-resolved' : null;
        publish('stdout', line + '\n', type && typeof id === 'string' ? { type, id } : null);
      }
      if (lines) {
        // Retain only unanswered Claude requests, including when another tab replies.
        const answering = new Set<string>();
        session.write = async data => {
          const record = parseRecord(data);
          if (record?.type !== 'control_response') return handle.write(data);
          const response = record.response;
          const id = isRecord(response) ? response.request_id : undefined;
          if (typeof id !== 'string' || !id || answering.has(id) || !session.events.some(row => row.approvalId === id)) return;
          answering.add(id);
          try {
            await handle.write(data);
            claudeLine(JSON.stringify({ type: 'control_cancel_request', request_id: id }));
          } finally { answering.delete(id); }
        };
      }
      handle.onOutput('stdout', data => {
        if (lines) lines.push(data).forEach(claudeLine);
        else publish('stdout', data, interactive ? parseApprovalEvent(data) : null);
      });
      handle.onOutput('stderr', data => publish('stderr', data));
      handle.onExit((code, signal) => {
        lines?.flush().forEach(claudeLine);
        session.exit = [code, signal];
        appLog[code === 0 || session.stopped ? 'info' : 'warn']('cli', 'cli-exit', {
          ...ref, exitCode: code, signal, durationMs: Date.now() - startedAt,
        });
        if (persistence?.onExit) enqueuePersist(session, () => persistence.onExit!(key, code, signal, session.stopped));
        broadcast({ type: 'exit', id: key, code, signal, stopped: session.stopped });
        emit(session, 'exit', session.exit);
        scheduleRemoval(session);
      });
      handle.onError(error => {
        session.error = { message: error.message, code: errorCode(error) };
        const prompt = session.meta?.prompt;
        appLog.error('cli', 'cli-error', { ...ref, ...errorFields(error, prompt ? [prompt] : []) });
        if (persistence?.onError) enqueuePersist(session, () => persistence.onError!(key, session.error!));
        broadcast({ type: 'error', id: key, error: session.error });
        emit(session, 'error', [session.error]);
        scheduleRemoval(session);
      });
      return key;
    },

    /**
     * Replay buffered output from `fromSeq`, then follow live events with no gap and no duplicate:
     * both happen synchronously, so no chunk can arrive in between.
     */
    attach(id: string, fromSeq: number, listener: SessionListener): {
      detach: () => void;
      interactive?: true;
      stopped?: true;
      meta?: SessionMeta;
      hostPersisted?: true;
      firstSeq: number;
      lastSeq: number;
      truncated: boolean;
    } {
      const session = get(id);
      const from = Number.isSafeInteger(fromSeq) && fromSeq > 0 ? fromSeq : 0;
      const firstSeq = session.events[0]?.seq ?? session.nextSeq;
      for (const item of session.events) {
        if (item.approvalId && (session.exit || session.error)) continue;
        if (item.seq >= from) listener(item.channel, [item.data, item.seq]);
      }
      if (session.stopped && !session.error) listener('stopped', []);
      // An already finished session reports its terminal event once; it has nothing live to follow.
      if (session.error) listener('error', [session.error]);
      else if (session.exit) listener('exit', session.exit);
      else session.listeners.add(listener);
      return {
        detach: () => session.listeners.delete(listener),
        ...(session.handle.interactive ? { interactive: true as const } : {}),
        ...(session.stopped ? { stopped: true as const } : {}),
        ...(session.meta ? { meta: session.meta } : {}),
        ...(session.hostPersisted ? { hostPersisted: true as const } : {}),
        firstSeq, lastSeq: session.nextSeq - 1,
        // Output the UI asked for was already evicted from the ring buffer.
        truncated: session.dropped && (from < firstSeq || session.handle.interactive === true),
      };
    },

    subscribe(listener: SyncListener): () => void {
      syncListeners.add(listener);
      return () => syncListeners.delete(listener);
    },

    status(id: string): {
      state: 'missing' | 'error' | 'exited' | 'running';
      pid?: number | null;
      lastSeq?: number;
      exit?: [number | null, string | null] | null;
      error?: SessionError | null;
      stopped?: true;
      meta?: SessionMeta;
      hostPersisted?: true;
    } {
      const session = sessions.get(String(id));
      if (!session) return { state: 'missing' as const };
      const state = session.error ? 'error' as const : session.exit ? 'exited' as const : 'running' as const;
      return {
        state,
        pid: session.pid,
        lastSeq: session.nextSeq - 1,
        exit: session.exit,
        error: session.error,
        ...(session.stopped ? { stopped: true as const } : {}),
        ...(session.meta ? { meta: session.meta } : {}),
        ...(session.hostPersisted ? { hostPersisted: true as const } : {}),
      };
    },

    list() {
      return [...sessions.keys()].map(id => ({ id, ...this.status(id) }));
    },

    write: (id: string, data: string) => get(id).write(data),
    end: (id: string) => get(id).handle.end(),
    /** Stop exactly this turn; other sessions are untouched. */
    async kill(id: string, signal: KillSignal = 'SIGTERM') {
      const session = sessions.get(String(id));
      if (!session || session.exit || session.error) return;
      if (!session.stopped) {
        session.stopped = true;
        if (persistence?.onStopped) enqueuePersist(session, () => persistence.onStopped!(session.id));
        broadcast({ type: 'stopped', id: session.id });
        emit(session, 'stopped', []);
      }
      await session.handle.kill(signal);
    },

    /** MCP sessions live next to the agent processes, so both survive a page reload. */
    mcp,

    /** Kill everything when the bridge service itself stops. */
    dispose() {
      mcp.dispose();
      syncListeners.clear();
      for (const session of sessions.values()) {
        if (session.timer) clearTimeout(session.timer);
        if (!session.exit && !session.error) void Promise.resolve(session.handle.kill('SIGKILL')).catch(() => {});
      }
      sessions.clear();
    },
  };
}

export type SessionHost = ReturnType<typeof createSessionHost>;

/** RPC methods for one connected UI. `detachAll` only stops its listeners; the sessions keep running. */
export function sessionMethods(sessions: SessionHost, send: RpcSend): { methods: RpcMethods; detachAll: () => void } {
  const attached = new Map<number, () => void>();
  const subscriptions = new Map<number, () => void>();

  function attach(callId: number, turnId: string, fromSeq: number) {
    attached.get(callId)?.();
    const { detach, ...info } = sessions.attach(turnId, fromSeq, (event, args) => send({ handle: callId, event, args }));
    attached.set(callId, detach);
    return info;
  }

  function subscribe(callId: number) {
    subscriptions.get(callId)?.();
    const detach = sessions.subscribe(event => send({ handle: callId, event: 'sync', args: [event] }));
    subscriptions.set(callId, detach);
    return { id: callId };
  }

  return {
    methods: {
      ...mcpMethods(sessions.mcp),
      'session.start': (_, id, cmd, args, opts) => sessions.start(
        requireString(id, 'ID sesi'),
        requireString(cmd, 'Perintah sesi'),
        requireStringArray(args, 'Argumen sesi'),
        opts,
      ),
      'session.attach': (callId, turnId, fromSeq) => attach(
        callId,
        requireString(turnId, 'ID giliran'),
        fromSeq === undefined ? 0 : requireSafeInt(fromSeq, 'fromSeq'),
      ),
      'session.subscribe': callId => subscribe(callId),
      'session.unsubscribe': (_, id) => {
        const key = requireSafeInt(id, 'ID langganan');
        subscriptions.get(key)?.();
        subscriptions.delete(key);
      },
      'session.status': (_, id) => sessions.status(requireString(id, 'ID sesi')),
      'session.list': () => sessions.list(),
      'session.write': (_, id, data) => sessions.write(requireString(id, 'ID sesi'), requireString(data, 'Data stdin')),
      'session.end': (_, id) => sessions.end(requireString(id, 'ID sesi')),
      'session.kill': (_, id, signal) => sessions.kill(requireString(id, 'ID sesi'), optionalKillSignal(signal)),
    },
    detachAll() {
      for (const detach of attached.values()) detach();
      attached.clear();
      for (const detach of subscriptions.values()) detach();
      subscriptions.clear();
    },
  };
}
