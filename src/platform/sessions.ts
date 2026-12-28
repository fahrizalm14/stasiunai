// Bridge-only extension outside the host contract: processes owned by the bridge service,
// so they survive a closed UI and can be attached again by turn ID.
import type { McpHub } from '../core/mcp/hub.js';
import type { KillSignal, OutputChannel, Platform, ProcessHandle, SpawnOptions } from './contract.js';
import type { SessionMeta, SessionSyncEvent } from './session-sync.js';

export interface AttachedSession {
  firstSeq: number;
  lastSeq: number;
  truncated: boolean;
  /** The process speaks an interactive protocol that the bridge tracks. */
  interactive?: boolean;
  /** True when Stop was requested through the host by any client. */
  stopped?: boolean;
  /** Turn metadata recorded by the host. */
  meta?: SessionMeta;
  /** True when the host itself owns SQLite persistence for this turn. */
  hostPersisted?: boolean;
}

export interface SessionHandle extends Omit<ProcessHandle, 'pid' | 'onOutput'> {
  turnId: string;
  /** Null when the session is missing. */
  attached: Promise<AttachedSession | null>;
  lastSeq: () => number;
  /** Resume without duplicates by attaching from the last seen seq + 1. */
  onOutput: (event: OutputChannel, listener: (chunk: string, seq: number) => void) => void;
  /** Notifies followers when any client stops this turn through the host. */
  onStopped?: (listener: () => void) => void;
}

export type SessionStartOptions = SpawnOptions & {
  /** Lets the bridge drive the interactive protocol and track approval requests for replay. */
  interactive?: unknown,
  /** Claude reports approvals over stdin and stdout; the bridge tracks them for replay. */
  claudeControl?: boolean,
  /** Optional turn metadata shared across connected clients. */
  meta?: SessionMeta,
};

export interface PlatformSessions {
  start: (turnId: string, cmd: string, args: string[], opts?: SessionStartOptions) => SessionHandle;
  attach: (turnId: string, fromSeq?: number) => SessionHandle;
  status: (turnId: string) => Promise<any>;
  list: () => Promise<any>;
  kill: (turnId: string, signal?: KillSignal) => Promise<any>;
  subscribe?: (listener: (event: SessionSyncEvent) => void) => () => void;
}

/** Interactive MCP sessions of the same service. */
export type HostPlatform = Platform & { sessions?: PlatformSessions; mcp?: McpHub };
