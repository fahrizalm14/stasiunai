import { createUiButton } from './primitives.js';
import { getLocale, onLocaleChange, t } from '../core/i18n/index.js';
// Shared quota meter UI helpers and sidebar quota details popover for all three agents.

import {
  isExhaustedStatus,
  modelQuota,
  windowLabel,
  type AgentId,
  type AgentQuota,
  type QuotaGroup,
  type QuotaSnapshot,
  type QuotaWindow,
} from '../core/quota.js';
import { AGENTS } from './agents.js';
import type { createPopover } from './popover.js';
import { createAgentIcon, createIcon } from './icons.js';
import { createSpinner } from './spinner.js';

type ErrorKind = '' | 'network' | 'auth' | 'error' | undefined;

const SHORT_DAYS = ['Min', 'Sen', 'Sel', 'Rab', 'Kam', 'Jum', 'Sab'];
const DAY_MS = 24 * 60 * 60 * 1000;
const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

/**
 * Format an ISO reset timestamp into local HH:MM, or "Hari HH:MM" if > 24 hours away.
 * @param {string|null|undefined} resetsAt
 * @param {number} [now=Date.now()]
 * @returns {string}
 */
/** Map a provider error kind to its user-facing note; empty or unknown kinds have no note. */
function errorNote(kind: ErrorKind): string | undefined {
  switch (kind) {
    case 'auth': return t('extra.localization.11');
    case 'network': return t('extra.localization.12');
    case 'error': return t('extra.localization.13');
    default: return undefined;
  }
}

export function formatResetTime(resetsAt: string | null | undefined, now: number = Date.now()): string {
  if (!resetsAt) return '';
  const date = new Date(resetsAt);
  const ms = date.getTime();
  if (!Number.isFinite(ms)) return '';
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  if (ms - now > DAY_MS) {
    const day = getLocale() === 'id' ? SHORT_DAYS[date.getDay()] : date.toLocaleDateString('en', { weekday: 'short' });
    return `${day} ${hh}:${mm}`;
  }
  return `${hh}:${mm}`;
}

/**
 * Format last-updated timestamp as "diperbarui N mnt lalu".
 * @param {string|number|null|undefined} updatedAt
 * @param {number} [now=Date.now()]
 * @returns {string}
 */
export function formatUpdatedAgo(updatedAt: string | number | null | undefined, now: number = Date.now()): string {
  if (updatedAt == null) return '';
  const ts = typeof updatedAt === 'number' ? updatedAt : Date.parse(updatedAt);
  if (!Number.isFinite(ts)) return '';
  const diff = Math.max(0, now - ts);
  if (diff < MINUTE_MS) return t('remaining.quota.just_now');
  if (diff < HOUR_MS) return t('extra.dynamic.8', { count: Math.floor(diff / MINUTE_MS) });
  if (diff < DAY_MS) return t('extra.dynamic.9', { count: Math.floor(diff / HOUR_MS) });
  return t('extra.dynamic.10', { count: Math.floor(diff / DAY_MS) });
}

/**
 * Determine severity level for a quota window bar: normal, warning (<20%), or danger (0% / rejected / blocked).
 * @param {import('../core/quota.js').QuotaWindow|null|undefined} win
 * @returns {'normal'|'warning'|'danger'}
 */
export function quotaBarLevel(win: QuotaWindow | null | undefined): 'normal' | 'warning' | 'danger' {
  if (!win) return 'normal';
  if (isExhaustedStatus(win.status)) return 'danger';
  if (win.remaining !== null && win.remaining <= 0) return 'danger';
  if (win.remaining !== null && win.remaining < 0.2) return 'warning';
  return 'normal';
}

/**
 * Build an accessible meter bar element (`role="meter"`, `aria-valuenow`).
 * @param {import('../core/quota.js').QuotaWindow} win
 * @param {{ thin?: boolean, label?: string }} [opts]
 * @returns {HTMLDivElement}
 */
export function createQuotaBar(win: QuotaWindow, opts: { thin?: boolean, label?: string } = {}): HTMLDivElement {
  const level = quotaBarLevel(win);
  const exhausted = isExhaustedStatus(win.status);
  const pct = win.remaining !== null
    ? Math.max(0, Math.min(100, Math.round(win.remaining * 100)))
    : (exhausted ? 0 : 0);

  const bar = document.createElement('div');
  bar.className = ['quota-bar', opts.thin ? 'is-thin' : '', `is-${level}`].filter(Boolean).join(' ');
  bar.setAttribute('role', 'meter');
  bar.setAttribute('aria-valuemin', '0');
  bar.setAttribute('aria-valuemax', '100');
  bar.setAttribute('aria-valuenow', String(pct));
  if (opts.label) bar.setAttribute('aria-label', opts.label);

  const fill = document.createElement('div');
  fill.className = 'quota-bar-fill';
  fill.style.width = `${pct}%`;
  bar.appendChild(fill);
  return bar;
}

/**
 * Extract the 5-hour window for an agent (selecting the matching group for Antigravity).
 * @param {import('../core/quota.js').AgentQuota|null|undefined} quota
 * @param {import('../core/quota.js').AgentId} agentId
 * @param {string} [modelId]
 * @returns {{ group: import('../core/quota.js').QuotaGroup, window: import('../core/quota.js').QuotaWindow } | null}
 */
export function getAgentFiveHourWindow(
  quota: AgentQuota | null | undefined,
  agentId: AgentId,
  modelId = '',
): { group: QuotaGroup, window: QuotaWindow } | null {
  if (!quota?.groups?.length) return null;
  // Only `data` is read by modelQuota here; loading and exhausted are intentionally empty.
  const status = modelQuota({
    data: { claude: null, codex: null, agy: null, [agentId]: quota },
    loading: {} as Record<AgentId, boolean>,
    exhausted: {} as Record<AgentId, boolean>,
  }, agentId, modelId);
  return status.group && status.window ? { group: status.group, window: status.window } : null;
}

/**
 * Countdown text such as "2 j 15 mnt lagi".
 * @param {string|null|undefined} resetsAt @param {number} now
 */
export function formatCountdown(resetsAt: string | null | undefined, now: number = Date.now()): string {
  const ms = resetsAt ? Date.parse(resetsAt) - now : NaN;
  if (!Number.isFinite(ms) || ms <= 0) return '';
  const minutes = Math.ceil(ms / MINUTE_MS);
  if (minutes < 60) return t('extra.dynamic.11', { count: minutes });
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return t('remaining.dynamic.9', { hours, minutes: minutes % 60 });
  return t('extra.dynamic.12', { count: Math.floor(hours / 24) });
}

/**
 * Status line for one agent/model shared by the popover and the chat limit card.
 * @param {import('../core/quota.js').QuotaSnapshot} snap @param {import('../core/quota.js').AgentId} agentId
 * @param {string} [modelId] @param {number} [now]
 */
export function describeModelQuota(
  snap: QuotaSnapshot,
  agentId: AgentId,
  modelId = '',
  now: number = Date.now(),
): string {
  const status = modelQuota(snap, agentId, modelId, now);
  if (status.state === 'blocked') {
    const reset = formatResetTime(status.resetsAt, now);
    return reset ? t('quota.exhausted_reset_countdown', { reset, countdown: formatCountdown(status.resetsAt, now) })
      : t('extra.localization.6');
  }
  if (status.state === 'awaiting') return t('extra.localization.7');
  if (status.state === 'unknown') return t('extra.localization.4');
  return formatQuotaSummary(status.window, now);
}

/**
 * Format compact summary text for the model menu header, e.g. "sisa 85% · reset 14:30".
 * @param {import('../core/quota.js').QuotaWindow|null|undefined} win
 * @param {number} [now=Date.now()]
 * @returns {string}
 */
export function formatQuotaSummary(win: QuotaWindow | null | undefined, now: number = Date.now()): string {
  if (!win) return t('extra.localization.4');
  const reset = formatResetTime(win.resetsAt, now);
  if (win.remaining === null) {
    if (isExhaustedStatus(win.status)) {
      return reset ? t('remaining.dynamic.10', { reset }) : t('extra.localization.5');
    }
    return reset ? t('quota.reset_at', { reset }) : t('extra.localization.4');
  }
  const pct = Math.max(0, Math.min(100, Math.round(win.remaining * 100)));
  return reset ? t('remaining.dynamic.11', { pct, reset }) : t('remaining.dynamic.12', { pct });
}

/**
 * Open the floating quota details popover anchored to a button (e.g. sidebar footer).
 * @param {ReturnType<typeof import('./popover.js').createPopover>} popover
 * @param {{
 *   anchor: HTMLElement,
 *   getSnapshot: () => import('../core/quota.js').QuotaSnapshot,
 *   onRefresh?: () => void,
 *   now?: () => number,
 * }} opts
 * @returns {{ refresh: () => void } | null}
 */
export function openQuotaPopover(
  popover: ReturnType<typeof createPopover>,
  opts: {
    anchor: HTMLElement,
    getSnapshot: () => QuotaSnapshot,
    onRefresh?: () => void,
    now?: () => number,
  },
): { refresh: () => void } | null {
  const { anchor, getSnapshot, onRefresh, now = Date.now } = opts;
  const body = document.createElement('div');
  body.className = 'quota-popover-body';

  function renderContent() {
    const snap = getSnapshot();
    const currentNow = now();
    const isAnyLoading = Boolean(snap.loading?.claude || snap.loading?.codex || snap.loading?.agy);
    const frag = document.createDocumentFragment();

    const header = document.createElement('div');
    header.className = 'quota-popover-header';
    const title = document.createElement('div');
    title.className = 'quota-popover-title';
    title.textContent = t('extra.localization.8');

    const refreshBtn = createUiButton({ variant: 'custom', className: 'quota-refresh-btn' });
    refreshBtn.setAttribute('aria-label', t('extra.localization.9'));
    refreshBtn.title = t('extra.localization.9');
    refreshBtn.disabled = isAnyLoading;
    if (isAnyLoading) {
      refreshBtn.appendChild(createSpinner({ size: 13 }));
    } else {
      refreshBtn.appendChild(createIcon('refresh', { size: 14 }));
    }
    refreshBtn.addEventListener('click', (event) => {
      event.stopPropagation();
      onRefresh?.();
    });

    header.append(title, refreshBtn);
    frag.appendChild(header);

    AGENTS.forEach((agent, index) => {
      if (index > 0) {
        const sep = document.createElement('div');
        sep.className = 'popover-divider';
        sep.setAttribute('role', 'separator');
        frag.appendChild(sep);
      }

      const section = document.createElement('div');
      section.className = 'quota-agent-section';
      section.dataset.agent = agent.id;

      const agentHead = document.createElement('div');
      agentHead.className = 'quota-agent-head';

      const agentLead = document.createElement('span');
      agentLead.className = 'quota-agent-lead';
      agentLead.appendChild(createAgentIcon(agent.id, 14));
      const agentName = document.createElement('span');
      agentName.className = 'quota-agent-name';
      agentName.textContent = agent.label;
      agentLead.appendChild(agentName);
      agentHead.appendChild(agentLead);

      const quota = snap.data?.[agent.id] ?? null;
      const agentLoading = Boolean(snap.loading?.[agent.id]);
      if (agentLoading) {
        agentHead.appendChild(createSpinner({ size: 12 }));
      } else if (quota?.updatedAt) {
        const updatedEl = document.createElement('span');
        updatedEl.className = 'quota-updated';
        const prefix = snap.stale?.[agent.id] ? t('extra.localization.10') : '';
        updatedEl.textContent = `${prefix}${formatUpdatedAgo(quota.updatedAt, currentNow)}`;
        agentHead.appendChild(updatedEl);
      }
      section.appendChild(agentHead);
      const errorText = errorNote(snap.errors?.[agent.id]);
      const note = errorText || (agent.id === 'claude' ? t('extra.localization.14') : '');
      if (note) {
        const noteEl = document.createElement('div');
        noteEl.className = 'quota-note';
        noteEl.textContent = note;
        section.appendChild(noteEl);
      }

      if (!quota?.groups?.length) {
        const empty = document.createElement('div');
        empty.className = 'quota-empty';
        empty.textContent = snap.errors?.[agent.id] ? t('extra.localization.15') : t('extra.localization.4');
        section.appendChild(empty);
      } else {
        for (const group of quota.groups) {
          const groupEl = document.createElement('div');
          groupEl.className = 'quota-group';

          if (quota.groups.length > 1) {
            const groupLabel = document.createElement('div');
            groupLabel.className = 'quota-group-label';
            groupLabel.textContent = group.label;
            groupEl.appendChild(groupLabel);
          }

          for (const win of group.windows) {
            const row = document.createElement('div');
            row.className = 'quota-window-row';

            const rowTop = document.createElement('div');
            rowTop.className = 'quota-window-top';

            const kindLabel = windowLabel(win.kind);
            const kindEl = document.createElement('span');
            kindEl.className = 'quota-window-kind';
            kindEl.textContent = kindLabel;

            const valueEl = document.createElement('span');
            valueEl.className = 'quota-window-value';
            const pctText = win.remaining !== null
              ? `${Math.max(0, Math.min(100, Math.round(win.remaining * 100)))}%`
              : (isExhaustedStatus(win.status) ? '0%' : '—');
            const resetText = formatResetTime(win.resetsAt, currentNow);
            const exhaustedWin = isExhaustedStatus(win.status) || (win.remaining !== null && win.remaining <= 0);
            const passed = Boolean(win.resetsAt) && Date.parse(win.resetsAt ?? '') <= currentNow;
            valueEl.textContent = exhaustedWin && passed ? t('extra.localization.7')
              : resetText ? t('quota.percent_reset_at', { percent: pctText, reset: resetText })
                : exhaustedWin ? t('quota.reset_unknown_percent', { percent: pctText }) : pctText;
            if (exhaustedWin && !passed && win.resetsAt) valueEl.title = formatCountdown(win.resetsAt, currentNow);

            rowTop.append(kindEl, valueEl);
            row.append(
              rowTop,
              createQuotaBar(win, { label: `${agent.label} ${group.label} ${kindLabel}` }),
            );
            groupEl.appendChild(row);
          }
          section.appendChild(groupEl);
        }
      }

      frag.appendChild(section);
    });

    body.replaceChildren(frag);
  }

  renderContent();

  const ownerDocument = document;
  let stopTranslation: (() => boolean) | undefined;
  const opened = popover.openCustom({
    anchor,
    content: body,
    className: 'popover-quota',
    role: 'dialog',
    label: t('extra.localization.16'),
    onClose: () => {
      stopTranslation?.();
    },
    align: 'left',
    preferAbove: true,
    minWidth: 300,
    estimatedHeight: 340,
  });

  if (!opened) return null;
  stopTranslation = onLocaleChange(() => {
    if (globalThis.document !== ownerDocument) {
      stopTranslation?.();
      return;
    }
    renderContent();
    popover.panel?.setAttribute('aria-label', t('extra.localization.16'));
  });

  return {
    refresh() {
      if (!popover.isOpen(anchor)) return;
      renderContent();
      popover.reposition({ anchor, align: 'left', preferAbove: true, minWidth: 300 });
    },
  };
}
