// Quota store: one source for sidebar, model picker, popover, and chat. Keeps the newest observation,
// persists snapshots (SQLite when attached, localStorage as a cache), and syncs at reset time with backoff.

import type { Platform } from '../platform/contract.js';
import { fetchAgyQuota, fetchCodexQuota, type FailureKind } from './quota-fetch.js';
import {
  fromClaudeLimit,
  isExhaustedStatus,
  sortWindows,
  type AgentId,
  type AgentQuota,
  type QuotaGroup,
  type QuotaWindow,
} from './quota-parse.js';
import { modelQuota, nextReset, type QuotaSnapshot } from './quota-status.js';
import type { QuotaSnapshotRow } from './store/quota-snapshots.js';
import { field, isList, isRecord, type Loose } from './untrusted.js';

export {
  agyGroupLabel, fromClaudeLimit, isExhaustedStatus, parseAgyUsage, parseCodexRateLimits, selectAgyGroup,
} from './quota-parse.js';
export { isAgentQuotaExhausted, modelQuota, quotaLevel, windowLabel } from './quota-status.js';
export type { AgentId, AgentQuota, QuotaGroup, QuotaSnapshot, QuotaWindow };

/** The part of the SQLite quota store the quota store uses. */
export interface QuotaRepo {
  saveQuotaSnapshots(rows: QuotaSnapshotRow[]): Promise<number>;
  listQuotaSnapshots(provider?: string | null): Promise<QuotaSnapshotRow[]>;
}

export interface QuotaStoreOptions {
  storage?: Storage | null;
  now?: () => number;
  agyCommand?: string;
  pollMs?: number;
  setTimer?: typeof setTimeout;
  clearTimer?: typeof clearTimeout;
}

export type PlatformSource = Platform | (() => Platform | null) | null;

type QuotaErrorKind = '' | FailureKind;
type TimerHandle = ReturnType<typeof setTimeout>;

const STORAGE_KEY = 'stasiunai:quota';
const AGY_POLL_MS = 5 * 60 * 1000;
const BACKOFF_MS = [30_000, 60_000, 120_000, 300_000, 600_000];
const MAX_TIMER_MS = 2 ** 31 - 1;
const AGENTS: readonly AgentId[] = ['claude', 'codex', 'agy'];

function isAgent(value: unknown): value is AgentId {
  return (AGENTS as readonly unknown[]).includes(value);
}

function observedAt(quota: AgentQuota | null | undefined): number {
  return quota ? Date.parse(quota.updatedAt) || 0 : 0;
}

/** Only the fields the UI reads are checked; the rest of a cached window is trusted as before. */
function isStoredQuota(value: unknown, agent: AgentId): value is AgentQuota {
  if (!isRecord(value) || value.agent !== agent) return false;
  const groups = value.groups;
  return isList(groups) && groups.length > 0 && groups.every(group => isRecord(group)
    && typeof group.label === 'string' && isList(group.windows)
    && group.windows.every(win => isRecord(win) && typeof win.kind === 'string'));
}

function readPersisted(storage: Storage | null | undefined): Record<AgentId, AgentQuota | null> {
  const result: Record<AgentId, AgentQuota | null> = { claude: null, codex: null, agy: null };
  if (!storage) return result;
  try {
    const parsed: unknown = JSON.parse(storage.getItem(STORAGE_KEY) || 'null');
    for (const agent of AGENTS) {
      const entry = field(parsed, agent);
      if (isStoredQuota(entry, agent)) result[agent] = entry;
    }
  } catch { /* Ignore malformed or restricted storage. */ }
  return result;
}

function writePersisted(storage: Storage | null | undefined, data: Record<AgentId, AgentQuota | null>): void {
  try { storage?.setItem(STORAGE_KEY, JSON.stringify(data)); } catch { /* Best-effort cache. */ }
}

export function snapshotRows(quota: AgentQuota): QuotaSnapshotRow[] {
  const observed = observedAt(quota);
  return quota.groups.flatMap(group => group.windows.map(win => ({
    provider: quota.agent, account: '', modelGroup: group.label, windowKind: win.kind,
    remaining: win.remaining, resetsAt: win.resetsAt, status: win.status,
    windowMinutes: win.windowMinutes ?? null, limitId: win.limitId ?? null,
    source: quota.source ?? quota.agent, observedAt: observed,
  })));
}

/** Rebuild per-provider quotas from stored rows. */
export function quotasFromRows(rows: readonly QuotaSnapshotRow[]): Partial<Record<AgentId, AgentQuota>> {
  const result: Partial<Record<AgentId, AgentQuota>> = {};
  for (const row of rows) {
    if (!isAgent(row.provider)) continue;
    let quota = result[row.provider];
    if (!quota) {
      quota = { agent: row.provider, groups: [], updatedAt: new Date(0).toISOString() };
      result[row.provider] = quota;
    }
    if (row.observedAt > observedAt(quota)) {
      quota.updatedAt = new Date(row.observedAt).toISOString();
      quota.source = row.source;
    }
    let group = quota.groups.find(item => item.label === row.modelGroup);
    if (!group) {
      group = { label: row.modelGroup, windows: [] };
      quota.groups.push(group);
    }
    group.windows.push({
      kind: row.windowKind, remaining: typeof row.remaining === 'number' ? row.remaining : null,
      resetsAt: row.resetsAt ?? null, status: row.status ?? null,
      ...(row.windowMinutes ? { windowMinutes: row.windowMinutes } : {}),
      ...(row.limitId ? { limitId: row.limitId } : {}),
    });
  }
  for (const quota of Object.values(result)) {
    for (const group of quota.groups) group.windows = sortWindows(group.windows);
  }
  return result;
}

/** Claude events can name only some windows; keep the others from the previous observation. */
function mergeWindows(previous: AgentQuota | null | undefined, next: AgentQuota): AgentQuota {
  if (!previous || next.agent !== 'claude') return next;
  const kinds = new Set(next.groups[0].windows.map(win => win.kind));
  const kept = (previous.groups[0]?.windows ?? []).filter(win => !kinds.has(win.kind));
  return { ...next, groups: [{ ...next.groups[0], windows: [...next.groups[0].windows, ...kept] }] };
}

export interface QuotaStore {
  getSnapshot(): QuotaSnapshot;
  onChange(cb: (snapshot: QuotaSnapshot) => void): () => boolean;
  recordLimit(event: unknown): void;
  refresh(agent: AgentId, options?: { force?: boolean }): Promise<AgentQuota | null>;
  refreshAll(options?: { force?: boolean }): Promise<(AgentQuota | null)[]>;
  attachRepo(next: QuotaRepo | null): Promise<void>;
  start(): void;
  stop(): void;
  status(agent: AgentId, modelId?: string): ReturnType<typeof modelQuota>;
}

/** Pull the failure kind a fetch attached to its error; anything unknown counts as a plain error. */
function errorKind(error: unknown): QuotaErrorKind {
  const kind = field(error, 'kind');
  return kind === 'auth' || kind === 'network' ? kind : 'error';
}

export function createQuotaStore(platformOrGetter: PlatformSource, opts: QuotaStoreOptions = {}): QuotaStore {
  let storage: Storage | null | undefined = opts.storage;
  if (storage === undefined) {
    try { storage = globalThis.localStorage; } catch { storage = null; }
  }
  const nowFn = opts.now ?? Date.now;
  const pollMs = opts.pollMs ?? AGY_POLL_MS;
  const setTimer = opts.setTimer ?? setTimeout;
  const clearTimer = opts.clearTimer ?? clearTimeout;
  const getPlatform: () => Platform | null = typeof platformOrGetter === 'function'
    ? platformOrGetter
    : () => platformOrGetter;

  const data = readPersisted(storage);
  const loading: Record<AgentId, boolean> = { claude: false, codex: false, agy: false };
  const exhausted: Record<AgentId, boolean> = { claude: false, codex: false, agy: false };
  const exhaustedUntil: Record<AgentId, string | null> = { claude: null, codex: null, agy: null };
  let codexBlockedAt = 0;
  const stale: Record<AgentId, boolean> = { claude: false, codex: false, agy: false };
  const errors: Record<AgentId, QuotaErrorKind> = { claude: '', codex: '', agy: '' };
  const failures: Record<AgentId, number> = { claude: 0, codex: 0, agy: 0 };
  const retryAt: Record<AgentId, number> = { claude: 0, codex: 0, agy: 0 };
  const inFlight = new Map<AgentId, Promise<AgentQuota | null>>();
  const listeners = new Set<(snapshot: QuotaSnapshot) => void>();
  let repo: QuotaRepo | null = null;
  let pollTimer: ReturnType<typeof setInterval> | null = null;
  let resetTimer: TimerHandle | null = null;
  let started = false;

  function getSnapshot(): QuotaSnapshot {
    return {
      data: { ...data }, loading: { ...loading }, exhausted: { ...exhausted },
      exhaustedUntil: { ...exhaustedUntil }, stale: { ...stale }, errors: { ...errors }, now: nowFn(),
    };
  }

  function notify(): void {
    const snap = getSnapshot();
    for (const cb of listeners) cb(snap);
    scheduleReset();
  }

  /** Accept an observation only if it is not older than what we already have. */
  function accept(agent: AgentId, next: AgentQuota): boolean {
    const current = data[agent];
    if (current && observedAt(next) < observedAt(current)) return false;
    // Re-reading the same local record without its own timestamp keeps the original observation time.
    if (current && !next.observed && agent !== 'claude'
      && JSON.stringify(current.groups) === JSON.stringify(next.groups)) {
      next = { ...next, updatedAt: current.updatedAt };
    }
    // A cached Codex rollout can predate the rejection that triggered this refresh.
    if (agent === 'codex' && exhausted.codex && observedAt(next) < codexBlockedAt) return false;
    const { observed: _observed, ...clean } = next;
    data[agent] = mergeWindows(current, clean);
    exhausted[agent] = false;
    exhaustedUntil[agent] = null;
    writePersisted(storage, data);
    const saved = data[agent];
    if (saved) void repo?.saveQuotaSnapshots(snapshotRows(saved)).catch(() => {});
    return true;
  }

  function recordLimit(event: unknown): void {
    const agent = field(event, 'agent');
    if (!isAgent(agent)) return;
    if (agent === 'claude') {
      const parsed = fromClaudeLimit(event, nowFn());
      if (parsed && accept('claude', { ...parsed, source: 'rate_limit_event' })) {
        stale.claude = false;
        errors.claude = '';
        notify();
        return;
      }
    }
    if (isExhaustedStatus(field(event, 'status'))) {
      if (agent === 'codex') codexBlockedAt = nowFn();
      exhausted[agent] = true;
      const resetsAt = field(event, 'resetsAt');
      exhaustedUntil[agent] = typeof resetsAt === 'string' ? resetsAt : null;
      notify();
    }
  }

  /** Sync one provider. Automatic syncs respect the failure backoff; a user refresh passes force. */
  function refresh(agent: AgentId, { force = false }: { force?: boolean } = {}): Promise<AgentQuota | null> {
    if (agent !== 'codex' && agent !== 'agy') return Promise.resolve(data[agent]);
    const pending = inFlight.get(agent);
    if (pending) return pending;
    const platform = getPlatform();
    if (!platform || (!force && nowFn() < retryAt[agent])) return Promise.resolve(data[agent]);
    loading[agent] = true;
    notify();
    const task = (async (): Promise<AgentQuota | null> => {
      try {
        const result = agent === 'codex'
          ? await fetchCodexQuota(platform, nowFn)
          : await fetchAgyQuota(platform, { agyCommand: opts.agyCommand, now: nowFn });
        failures[agent] = 0;
        retryAt[agent] = 0;
        errors[agent] = '';
        stale[agent] = false;
        if (result) accept(agent, { ...result, source: agent === 'codex' ? 'rollout' : 'agy-usage' });
        return data[agent];
      } catch (error: unknown) {
        // Keep the last data; mark it as such and wait before the next automatic attempt.
        errors[agent] = errorKind(error);
        stale[agent] = Boolean(data[agent]);
        retryAt[agent] = nowFn() + BACKOFF_MS[Math.min(failures[agent], BACKOFF_MS.length - 1)];
        failures[agent] += 1;
        return data[agent];
      } finally {
        loading[agent] = false;
        inFlight.delete(agent);
        notify();
      }
    })();
    inFlight.set(agent, task);
    return task;
  }

  function refreshAll({ force = false }: { force?: boolean } = {}): Promise<(AgentQuota | null)[]> {
    return Promise.all([refresh('codex', { force }), refresh('agy', { force })]);
  }

  /** At the earliest reset, relabel as awaiting and run one sync per provider that supports it. */
  function scheduleReset(): void {
    if (!started) return;
    if (resetTimer !== null) clearTimer(resetTimer);
    resetTimer = null;
    const now = nowFn();
    const snap = { data, exhaustedUntil };
    const times = AGENTS.map(agent => nextReset(snap, agent, now))
      .filter((time): time is number => time !== null);
    if (!times.length) return;
    const due = Math.min(...times);
    resetTimer = setTimer(() => {
      resetTimer = null;
      const fired = nowFn();
      for (const agent of AGENTS) {
        const reset = nextReset({ data, exhaustedUntil }, agent, due - 1);
        if (reset !== null && reset <= fired) void refresh(agent, { force: true });
      }
      notify();
    }, Math.min(MAX_TIMER_MS, Math.max(0, due - now) + 1_000));
    resetTimer?.unref?.();
  }

  /** Load stored snapshots and keep saving there. */
  async function attachRepo(next: QuotaRepo | null): Promise<void> {
    repo = next;
    if (!repo) return;
    try {
      const stored = quotasFromRows(await repo.listQuotaSnapshots());
      let changed = false;
      for (const agent of AGENTS) {
        const quota = stored[agent];
        if (quota && observedAt(quota) > observedAt(data[agent])) {
          data[agent] = quota;
          changed = true;
        } else if (data[agent]) {
          void repo.saveQuotaSnapshots(snapshotRows(data[agent])).catch(() => {});
        }
      }
      if (changed) {
        writePersisted(storage, data);
        notify();
      }
    } catch { /* The localStorage cache still works. */ }
  }

  function start(): void {
    started = true;
    void refreshAll();
    scheduleReset();
    if (pollTimer !== null) return;
    pollTimer = setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState && document.visibilityState !== 'visible') return;
      void refresh('agy');
    }, pollMs);
    pollTimer?.unref?.();
  }

  function stop(): void {
    started = false;
    if (pollTimer !== null) clearInterval(pollTimer);
    if (resetTimer !== null) clearTimer(resetTimer);
    pollTimer = null;
    resetTimer = null;
  }

  return {
    getSnapshot,
    onChange(cb) {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    recordLimit, refresh, refreshAll, attachRepo, start, stop,
    status: (agent, modelId = '') => modelQuota(getSnapshot(), agent, modelId),
  };
}
