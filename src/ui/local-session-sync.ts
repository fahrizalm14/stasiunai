// Client-side helper for following host-owned sessions across windows without duplicate writes.
import type { Platform } from '../platform/contract.js';
import type { PlatformSessions } from '../platform/sessions.js';
import type { SessionError, SessionMeta, SessionSyncEvent } from '../platform/session-sync.js';

export interface TrackedSession {
  id: string;
  meta: SessionMeta | null;
  pendingApprovals: Set<string>;
  stopped: boolean;
  exited: boolean;
  exitCode: number | null;
  exitSignal: string | null;
  error: SessionError | null;
}

export interface LocalSessionSyncHandlers {
  onStarted?: (session: TrackedSession) => void;
  onApproval?: (session: TrackedSession, approvalId: string) => void;
  onApprovalResolved?: (session: TrackedSession, approvalId: string) => void;
  onStopped?: (session: TrackedSession) => void;
  onExit?: (session: TrackedSession) => void;
  onError?: (session: TrackedSession, error: SessionError) => void;
  onChange?: (sessions: ReadonlyMap<string, TrackedSession>) => void;
}

function getSessions(platform: Platform | null | undefined): PlatformSessions | undefined {
  if (!platform) return undefined;
  return (platform as { sessions?: PlatformSessions }).sessions;
}

/** True when the platform exposes a session host capable of starting new shared turns. */
export function canStartHostSession(platform: Platform | null | undefined): boolean {
  return typeof getSessions(platform)?.start === 'function';
}

/** Single-writer guard: skip client SQLite writes when the host owns persistence for this turn. */
export function shouldClientPersist(info?: { hostPersisted?: boolean } | null): boolean {
  return info?.hostPersisted !== true;
}

/** Query whether the host already owns SQLite persistence for a given turn ID. */
export async function isHostSessionPersisted(platform: Platform | null | undefined, sessionKey?: string): Promise<boolean> {
  if (!sessionKey) return false;
  const statusFn = getSessions(platform)?.status;
  if (typeof statusFn !== 'function') return false;
  try {
    const info: unknown = await statusFn(sessionKey);
    return typeof info === 'object' && info !== null && (info as { hostPersisted?: unknown }).hostPersisted === true;
  } catch {
    return false;
  }
}

/**
 * Subscribe to host session sync broadcasts and maintain a deduplicated view of active turns.
 * Clients may freely inspect different chats while receiving updates for any running turn.
 */
export function createLocalSessionSync(handlers: LocalSessionSyncHandlers = {}) {
  const sessions = new Map<string, TrackedSession>();
  let unsubscribe: (() => void) | null = null;

  function ensure(id: string): TrackedSession {
    let entry = sessions.get(id);
    if (!entry) {
      entry = {
        id,
        meta: null,
        pendingApprovals: new Set<string>(),
        stopped: false,
        exited: false,
        exitCode: null,
        exitSignal: null,
        error: null,
      };
      sessions.set(id, entry);
    }
    return entry;
  }

  function apply(event: SessionSyncEvent): void {
    const entry = ensure(event.id);
    let changed = false;
    switch (event.type) {
      case 'started': {
        entry.meta = event.meta;
        changed = true;
        handlers.onStarted?.(entry);
        break;
      }
      case 'approval': {
        if (!entry.pendingApprovals.has(event.approvalId)) {
          entry.pendingApprovals.add(event.approvalId);
          changed = true;
          handlers.onApproval?.(entry, event.approvalId);
        }
        break;
      }
      case 'approval-resolved': {
        if (entry.pendingApprovals.delete(event.approvalId)) {
          changed = true;
          handlers.onApprovalResolved?.(entry, event.approvalId);
        }
        break;
      }
      case 'stopped': {
        if (!entry.stopped) {
          entry.stopped = true;
          changed = true;
          handlers.onStopped?.(entry);
        }
        break;
      }
      case 'exit': {
        if (!entry.exited) {
          entry.exited = true;
          entry.exitCode = event.code;
          entry.exitSignal = event.signal;
          if (event.stopped) entry.stopped = true;
          entry.pendingApprovals.clear();
          changed = true;
          handlers.onExit?.(entry);
        }
        break;
      }
      case 'error': {
        entry.error = event.error;
        changed = true;
        handlers.onError?.(entry, event.error);
        break;
      }
    }
    if (changed) handlers.onChange?.(sessions);
  }

  return {
    attach(platform: Platform | null | undefined): () => void {
      unsubscribe?.();
      unsubscribe = null;
      const subscribe = getSessions(platform)?.subscribe;
      if (typeof subscribe !== 'function') return () => {};
      unsubscribe = subscribe(apply);
      return () => {
        unsubscribe?.();
        unsubscribe = null;
      };
    },
    apply,
    get(turnId: string): TrackedSession | undefined {
      return sessions.get(turnId);
    },
    forConversation(conversationId: string): TrackedSession[] {
      return Array.from(sessions.values()).filter(entry => entry.meta?.conversationId === conversationId);
    },
    list(): TrackedSession[] {
      return Array.from(sessions.values());
    },
    clear(): void {
      sessions.clear();
      handlers.onChange?.(sessions);
    },
    dispose(): void {
      unsubscribe?.();
      unsubscribe = null;
      sessions.clear();
    },
  };
}
