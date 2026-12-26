// Quota availability per model: which window blocks it, when it resets, and what the indicator shows.

import { t } from './i18n/index.js';
import {
  isExhaustedStatus,
  selectAgyGroup,
  type AgentId,
  type AgentQuota,
  type QuotaGroup,
  type QuotaWindow,
} from './quota-parse.js';

export type { AgentId, AgentQuota, QuotaGroup, QuotaWindow } from './quota-parse.js';

export interface QuotaSnapshot {
  data: Record<AgentId, AgentQuota | null>;
  loading: Record<AgentId, boolean>;
  exhausted: Record<AgentId, boolean>;
  exhaustedUntil?: Record<AgentId, string | null>;
  stale?: Record<AgentId, boolean>;
  errors?: Record<AgentId, '' | 'network' | 'auth' | 'error'>;
  now?: number;
}

export type Availability = 'available' | 'blocked' | 'awaiting' | 'unknown';

export interface ModelQuota {
  state: Availability;
  group: QuotaGroup | null;
  window: QuotaWindow | null;
  blocking: QuotaWindow[];
  resetsAt: string | null;
}

export interface QuotaLevel {
  remaining: number | null;
  tone: 'normal' | 'warning' | 'danger';
  title: string;
  state: Availability;
}

export const AGENT_LABELS: Record<AgentId, string> = {
  claude: 'Claude Code',
  codex: 'Codex',
  agy: 'Antigravity',
};

export function windowLabel(kind: string): string {
  if (kind === '5h') return t('quota.hours', { count: 5 });
  if (kind === 'week') return t('quota.weekly');
  const minutes = /^(\d+)m$/.exec(kind)?.[1];
  if (minutes) return Number(minutes) % 1440 === 0 ? t('quota.days', { count: Number(minutes) / 1440 })
    : t('quota.hours', { count: Math.round(Number(minutes) / 60) });
  return kind.replace(/_/g, ' ');
}

export function isWindowExhausted(win: QuotaWindow): boolean {
  return isExhaustedStatus(win.status) || (win.remaining !== null && win.remaining <= 0);
}

const ms = (iso: string | null | undefined): number => (iso ? Date.parse(iso) : NaN);

/**
 * Quota group that applies to a model, or null when the mapping is unknown.
 */
export function quotaGroup(snapshot: QuotaSnapshot | null | undefined, agent: AgentId, modelId = ''): QuotaGroup | null {
  const quota = snapshot?.data?.[agent];
  if (!quota?.groups?.length) return null;
  return agent === 'agy' ? selectAgyGroup(quota, modelId) : quota.groups[0];
}

/**
 * Decide whether a model can run now. A reset that passed without a newer observation is
 * "awaiting": the old block no longer applies, but nothing confirms the model is free yet.
 */
export function modelQuota(
  snapshot: QuotaSnapshot | null | undefined,
  agent: AgentId,
  modelId = '',
  now: number = snapshot?.now ?? Date.now(),
): ModelQuota {
  const group = quotaGroup(snapshot, agent, modelId);
  const exhaustedUntil = snapshot?.exhaustedUntil?.[agent] ?? null;
  const flagged = Boolean(snapshot?.exhausted?.[agent]);
  const windows = group?.windows ?? [];
  const exhausted = windows.filter(isWindowExhausted);
  const blocking = exhausted.filter(win => !(ms(win.resetsAt) <= now));
  const passed = exhausted.filter(win => ms(win.resetsAt) <= now);
  const flagActive = flagged && !(ms(exhaustedUntil) <= now);
  if (blocking.length || flagActive) {
    // The latest reset decides: a weekly block outlives a short window that already reset.
    const resets: (string | null)[] = [...blocking.map(win => win.resetsAt), ...(flagActive ? [exhaustedUntil] : [])];
    const known = resets.every(Boolean);
    const resetsAt = known ? resets.reduce((a, b) => (ms(a) >= ms(b) ? a : b)) : null;
    return { state: 'blocked', group, window: blocking[0] ?? null, blocking, resetsAt };
  }
  if (passed.length || (flagged && ms(exhaustedUntil) <= now)) {
    return { state: 'awaiting', group, window: passed[0] ?? null, blocking: [], resetsAt: null };
  }
  if (!group) return { state: 'unknown', group: null, window: null, blocking: [], resetsAt: null };
  const lowest = windows.filter(win => typeof win.remaining === 'number')
    .reduce<QuotaWindow | null>((low, win) => (!low || (win.remaining ?? 0) < (low.remaining ?? 0) ? win : low), null);
  return { state: 'available', group, window: lowest ?? windows[0] ?? null, blocking: [], resetsAt: null };
}

/**
 * Compact level for the sidebar ring and model pill: the blocking window first, otherwise the lowest one.
 */
export function quotaLevel(snapshot: QuotaSnapshot | null | undefined, agent: AgentId, modelId = ''): QuotaLevel | null {
  const status = modelQuota(snapshot, agent, modelId);
  const win = status.window;
  const scope = agent === 'agy' && status.group?.label ? ` ${status.group.label}` : '';
  const name = `${AGENT_LABELS[agent] || agent}${scope}`;
  if (status.state === 'blocked') {
    return { remaining: win?.remaining ?? 0, tone: 'danger', state: 'blocked',
      title: `${name} · ${t('quota.exhausted_short')}${win ? ` (${windowLabel(win.kind)})` : ''}` };
  }
  if (status.state === 'awaiting') {
    return { remaining: null, tone: 'normal', state: 'awaiting', title: `${name} · ${t('extra.localization.7')}` };
  }
  if (!win || typeof win.remaining !== 'number') return null;
  const stale = snapshot?.stale?.[agent] ? ' · ' + t('quota.stale') : '';
  return {
    remaining: win.remaining, tone: win.remaining < 0.2 ? 'warning' : 'normal', state: 'available',
    title: `${name} · ${t('remaining.dynamic.12', { pct: Math.round(win.remaining * 100) })} (${windowLabel(win.kind)})${stale}`,
  };
}

/**
 * True only when confirmed data blocks the model now.
 */
export function isAgentQuotaExhausted(snapshot: QuotaSnapshot | null | undefined, agent: AgentId, modelId = ''): boolean {
  return modelQuota(snapshot, agent, modelId).state === 'blocked';
}

/**
 * Earliest future reset across all windows, used to schedule one sync per provider.
 */
export function nextReset(
  snapshot: Pick<QuotaSnapshot, 'data' | 'exhaustedUntil'>,
  agent: AgentId,
  now: number,
): number | null {
  const times = (snapshot.data[agent]?.groups ?? []).flatMap(group => group.windows)
    .map(win => ms(win.resetsAt)).concat(ms(snapshot.exhaustedUntil?.[agent] ?? null))
    .filter(time => Number.isFinite(time) && time > now);
  return times.length ? Math.min(...times) : null;
}
