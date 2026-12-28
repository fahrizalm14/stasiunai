// Stage 2: background host LaunchAgent config, reconnect cursor deduplication, and restart recovery.
import {
  DEFAULT_LAUNCH_AGENT_LABEL,
  type ActiveTurnCheckpoint,
  type RemoteStorageAdapter,
} from './types.js';

export interface LaunchAgentOptions {
  label?: string;
  executablePath: string;
  args?: string[];
  homeDir: string;
  logDir?: string;
  runAtLoad?: boolean;
  keepAlive?: boolean;
}

export interface ReconnectEvent {
  turnId: string;
  seq: number;
  eventId?: string;
}

export interface HostCheckpointState {
  bootId: string;
  turns: ActiveTurnCheckpoint[];
  updatedAt: number;
}

export interface RestartRecoveryResult {
  interrupted: ActiveTurnCheckpoint[];
  retained: ActiveTurnCheckpoint[];
}

export const RESTART_INTERRUPTED_REASON = 'Terputus karena komputer dimulai ulang.';

function escapeXml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

function assertAbsolutePath(value: string, label: string): string {
  if (!value || !value.startsWith('/') || value.includes('\0') || value.includes('\n') || value.includes('\r')) {
    throw new Error(`${label} harus berupa path absolut yang valid.`);
  }
  return value;
}

function sanitizeLabel(label: string): string {
  if (!/^[a-zA-Z0-9._-]+$/.test(label)) {
    throw new Error('Label LaunchAgent tidak valid.');
  }
  return label;
}

/** Compute the macOS LaunchAgent plist path inside ~/Library/LaunchAgents. */
export function launchAgentPlistPath(homeDir: string, label = DEFAULT_LAUNCH_AGENT_LABEL): string {
  const home = assertAbsolutePath(homeDir, 'homeDir').replace(/\/+$/, '');
  const safeLabel = sanitizeLabel(label);
  return `${home}/Library/LaunchAgents/${safeLabel}.plist`;
}

/**
 * Generate a safe macOS LaunchAgent plist XML using absolute paths and ProgramArguments array.
 * Never embeds a shell invocation.
 */
export function buildLaunchAgentPlist(options: LaunchAgentOptions): string {
  const label = sanitizeLabel(options.label ?? DEFAULT_LAUNCH_AGENT_LABEL);
  const exe = assertAbsolutePath(options.executablePath, 'executablePath');
  const home = assertAbsolutePath(options.homeDir, 'homeDir').replace(/\/+$/, '');
  const logDir = assertAbsolutePath(options.logDir ?? `${home}/.stasiunai/logs`, 'logDir').replace(/\/+$/, '');
  const args = [exe, ...(options.args ?? ['--background-host'])];
  for (const arg of args) {
    if (arg.includes('\0')) throw new Error('Argumen LaunchAgent tidak valid.');
  }
  const argLines = args.map(arg => `    <string>${escapeXml(arg)}</string>`).join('\n');
  const runAtLoad = options.runAtLoad ? 'true' : 'false';
  const keepAlive = options.keepAlive ? 'true' : 'false';
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '  <key>Label</key>',
    `  <string>${escapeXml(label)}</string>`,
    '  <key>ProgramArguments</key>',
    '  <array>',
    argLines,
    '  </array>',
    '  <key>RunAtLoad</key>',
    `  <${runAtLoad}/>`,
    '  <key>KeepAlive</key>',
    `  <${keepAlive}/>`,
    '  <key>StandardOutPath</key>',
    `  <string>${escapeXml(`${logDir}/host.out.log`)}</string>`,
    '  <key>StandardErrorPath</key>',
    `  <string>${escapeXml(`${logDir}/host.err.log`)}</string>`,
    '</dict>',
    '</plist>',
    '',
  ].join('\n');
}

/**
 * Tracks per-turn sequence cursors across WebSocket reconnects so missed events are loaded
 * strictly once without duplicating messages or re-running commands.
 */
export function createReconnectTracker() {
  const cursors = new Map<string, number>();
  const seenEventIds = new Map<string, Set<string>>();

  function ensureSeen(turnId: string): Set<string> {
    let set = seenEventIds.get(turnId);
    if (!set) {
      set = new Set<string>();
      seenEventIds.set(turnId, set);
    }
    return set;
  }

  return {
    /** Next sequence number to request when re-attaching after a disconnect. */
    nextFromSeq(turnId: string): number {
      const last = cursors.get(turnId);
      return last === undefined ? 0 : last + 1;
    },
    lastSeq(turnId: string): number | null {
      return cursors.get(turnId) ?? null;
    },
    /** Record a known cursor (for example loaded from persisted SQLite/checkpoint). */
    seed(turnId: string, lastSeq: number): void {
      if (!Number.isSafeInteger(lastSeq) || lastSeq < 0) return;
      const current = cursors.get(turnId);
      if (current === undefined || lastSeq > current) cursors.set(turnId, lastSeq);
    },
    /**
     * Accept an event if it has not been processed yet.
     * Returns false for duplicate seq numbers or duplicate explicit event IDs.
     */
    accept(event: ReconnectEvent): boolean {
      const { turnId, seq, eventId } = event;
      if (!Number.isSafeInteger(seq) || seq < 0) return false;
      const seen = ensureSeen(turnId);
      if (eventId && seen.has(eventId)) return false;
      const current = cursors.get(turnId);
      if (current !== undefined && seq <= current) return false;
      cursors.set(turnId, seq);
      if (eventId) seen.add(eventId);
      return true;
    },
    /** Clear tracking state once a turn has reached a terminal state. */
    clear(turnId: string): void {
      cursors.delete(turnId);
      seenEventIds.delete(turnId);
    },
    /** Export cursors for reconnect diagnostics or persistence. */
    snapshot(): Record<string, number> {
      const out: Record<string, number> = {};
      for (const [id, seq] of cursors) out[id] = seq;
      return out;
    },
  };
}

/**
 * Mark turns that were still running during a previous computer boot/instance as interrupted.
 * Turns from the current boot stay active so clients simply re-attach to them.
 */
export function detectRestartInterruptedTurns(
  currentBootId: string,
  checkpoints: readonly ActiveTurnCheckpoint[],
  now = Date.now(),
): RestartRecoveryResult {
  const interrupted: ActiveTurnCheckpoint[] = [];
  const retained: ActiveTurnCheckpoint[] = [];
  for (const turn of checkpoints) {
    if (turn.status === 'running' && turn.bootId !== currentBootId) {
      interrupted.push({
        ...turn,
        status: 'interrupted',
        updatedAt: now,
        interruptedReason: RESTART_INTERRUPTED_REASON,
      });
    } else {
      retained.push({ ...turn });
    }
  }
  return { interrupted, retained };
}

/**
 * Manages persisted host boot checkpoints so restarts cleanly mark interrupted work
 * while live reconnects preserve running turns.
 */
export function createHostCheckpointStore(storage: RemoteStorageAdapter, currentBootId: string) {
  let state: HostCheckpointState = {
    bootId: currentBootId,
    turns: [],
    updatedAt: Date.now(),
  };

  function parseState(raw: string | null): HostCheckpointState | null {
    if (!raw) return null;
    try {
      const parsed: unknown = JSON.parse(raw);
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
      const obj = parsed as Partial<HostCheckpointState>;
      if (typeof obj.bootId !== 'string' || !Array.isArray(obj.turns)) return null;
      return {
        bootId: obj.bootId,
        turns: obj.turns.filter((t): t is ActiveTurnCheckpoint =>
          typeof t === 'object' && t !== null && typeof t.turnId === 'string' && typeof t.bootId === 'string',
        ),
        updatedAt: typeof obj.updatedAt === 'number' ? obj.updatedAt : Date.now(),
      };
    } catch {
      return null;
    }
  }

  async function persist(): Promise<void> {
    state.updatedAt = Date.now();
    await storage.write(JSON.stringify(state, null, 2));
  }

  return {
    async loadAndRecover(now = Date.now()): Promise<RestartRecoveryResult> {
      const previous = parseState(await storage.read());
      if (!previous) {
        state = { bootId: currentBootId, turns: [], updatedAt: now };
        await persist();
        return { interrupted: [], retained: [] };
      }
      const result = detectRestartInterruptedTurns(currentBootId, previous.turns, now);
      state = {
        bootId: currentBootId,
        turns: [...result.retained, ...result.interrupted],
        updatedAt: now,
      };
      await persist();
      return result;
    },
    async upsertTurn(turn: Omit<ActiveTurnCheckpoint, 'bootId' | 'updatedAt'>, now = Date.now()): Promise<void> {
      const entry: ActiveTurnCheckpoint = { ...turn, bootId: currentBootId, updatedAt: now };
      const index = state.turns.findIndex(item => item.turnId === turn.turnId);
      if (index >= 0) state.turns[index] = entry;
      else state.turns.push(entry);
      await persist();
    },
    getTurns(): readonly ActiveTurnCheckpoint[] {
      return state.turns;
    },
    /** Keep active work running when the UI window closes if keepAliveOnClose is enabled. */
    shouldKeepAliveOnClose(keepAliveOnClose: boolean): boolean {
      return keepAliveOnClose;
    },
  };
}
