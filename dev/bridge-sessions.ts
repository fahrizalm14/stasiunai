// Bridge-owned persistent process sessions. A session belongs to the bridge service, not to a
// WebSocket, so a closed or reloaded UI no longer kills it and can attach again by turn ID.
// State lives in memory: if the bridge itself restarts, sessions are gone and report "missing".

import { lineBuffer, parseRecord } from '../src/core/agents/common.js';
import { interactiveProcess } from '../src/core/agents/interactive-process.js';
import type { InteractiveOptions } from '../src/core/agents/interactive-protocols.js';
import type { KillSignal, OutputChannel, Platform, ProcessHandle, SpawnOptions } from '../src/platform/contract.js';

interface OutputEvent {
  seq: number;
  channel: OutputChannel;
  data: string;
  approvalId?: string;
}

interface ApprovalEvent {
  type?: unknown;
  id?: unknown;
}

interface SessionError {
  message: string;
  code?: string;
}

type SessionListener = (event: string, args: unknown[]) => void;

type SessionHandle = ProcessHandle & { interactive?: true };

interface Session {
  id: string;
  handle: SessionHandle;
  write: (data: string) => Promise<void>;
  pid: number | null;
  events: OutputEvent[];
  bytes: number;
  nextSeq: number;
  dropped: boolean;
  exit: [number | null, string | null] | null;
  error: SessionError | null;
  listeners: Set<SessionListener>;
  timer: ReturnType<typeof setTimeout> | null;
}

interface SessionStartOptions extends SpawnOptions {
  interactive?: InteractiveOptions;
  claudeControl?: boolean;
}

const DEFAULT_LIMITS = { bufferBytes: 4 * 1024 * 1024, retainMs: 10 * 60_000, maxSessions: 16 };

function rpcError(code: string, message: string) {
  return Object.assign(new Error(message), { code });
}

export function createSessionHost({ platform, limits = {} }: { platform: Platform; limits?: Partial<typeof DEFAULT_LIMITS> }) {
  const { bufferBytes, retainMs, maxSessions } = { ...DEFAULT_LIMITS, ...limits };
  const sessions = new Map<string, Session>();

  function emit(session: Session, event: string, args: unknown[]) {
    for (const listener of [...session.listeners]) listener(event, args);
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
    start(id: string, cmd: string, args: string[], opts: SessionStartOptions = {}) {
      const key = String(id ?? '').trim();
      if (!key) throw rpcError('EINVAL', 'ID giliran wajib diisi.');
      if (sessions.has(key)) throw rpcError('EEXIST', 'Giliran ini sudah berjalan atau sudah selesai.');
      const running = [...sessions.values()].filter(item => !item.exit && !item.error).length;
      if (running >= maxSessions) throw rpcError('EAGAIN', 'Terlalu banyak sesi yang berjalan.');
      const { interactive, claudeControl, ...spawnOptions } = opts;
      const raw = platform.proc.spawn(cmd, args, spawnOptions);
      const handle: SessionHandle = interactive ? interactiveProcess(raw, interactive) : raw;
      const session: Session = {
        id: key, handle, write: data => handle.write(data), pid: null, events: [], bytes: 0, nextSeq: 0, dropped: false,
        exit: null, error: null, listeners: new Set(), timer: null,
      };
      sessions.set(key, session);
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
        const row: OutputEvent = { seq, channel, data };
        if (event?.type === 'approval' && typeof event.id === 'string') row.approvalId = event.id;
        session.events.push(row);
        session.bytes += data.length;
        trim(session);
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
          const id = response && typeof response === 'object' ? (response as { request_id?: unknown }).request_id : undefined;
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
        else publish('stdout', data, interactive ? (JSON.parse(data) as ApprovalEvent | null) : null);
      });
      handle.onOutput('stderr', data => publish('stderr', data));
      handle.onExit((code, signal) => {
        lines?.flush().forEach(claudeLine);
        session.exit = [code, signal];
        emit(session, 'exit', session.exit);
        scheduleRemoval(session);
      });
      handle.onError(error => {
        const code = (error as { code?: unknown }).code;
        session.error = { message: error.message, code: typeof code === 'string' ? code : undefined };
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
      // An already finished session reports its terminal event once; it has nothing live to follow.
      if (session.error) listener('error', [session.error]);
      else if (session.exit) listener('exit', session.exit);
      else session.listeners.add(listener);
      return {
        detach: () => session.listeners.delete(listener),
        ...(session.handle.interactive ? { interactive: true as const } : {}),
        firstSeq, lastSeq: session.nextSeq - 1,
        // Output the UI asked for was already evicted from the ring buffer.
        truncated: session.dropped && (from < firstSeq || session.handle.interactive === true),
      };
    },

    status(id: string) {
      const session = sessions.get(String(id));
      if (!session) return { state: 'missing' as const };
      const state = session.error ? 'error' as const : session.exit ? 'exited' as const : 'running' as const;
      return { state, pid: session.pid, lastSeq: session.nextSeq - 1, exit: session.exit, error: session.error };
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
      await session.handle.kill(signal);
    },

    /** Kill everything when the bridge service itself stops. */
    dispose() {
      for (const session of sessions.values()) {
        if (session.timer) clearTimeout(session.timer);
        if (!session.exit && !session.error) void Promise.resolve(session.handle.kill('SIGKILL')).catch(() => {});
      }
      sessions.clear();
    },
  };
}
