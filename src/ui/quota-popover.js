// Shared quota meter UI helpers and sidebar quota details popover for all three agents.

import { isExhaustedStatus, selectAgyGroup } from '../core/quota.js';
import { AGENTS } from './agents.js';
import { createAgentIcon, createIcon } from './icons.js';
import { createSpinner } from './spinner.js';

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
export function formatResetTime(resetsAt, now = Date.now()) {
  if (!resetsAt) return '';
  const date = new Date(resetsAt);
  const ms = date.getTime();
  if (!Number.isFinite(ms)) return '';
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  if (ms - now > DAY_MS) {
    return `${SHORT_DAYS[date.getDay()]} ${hh}:${mm}`;
  }
  return `${hh}:${mm}`;
}

/**
 * Format last-updated timestamp as "diperbarui N mnt lalu".
 * @param {string|number|null|undefined} updatedAt
 * @param {number} [now=Date.now()]
 * @returns {string}
 */
export function formatUpdatedAgo(updatedAt, now = Date.now()) {
  if (updatedAt == null) return '';
  const ts = typeof updatedAt === 'number' ? updatedAt : Date.parse(updatedAt);
  if (!Number.isFinite(ts)) return '';
  const diff = Math.max(0, now - ts);
  if (diff < MINUTE_MS) return 'diperbarui baru saja';
  if (diff < HOUR_MS) return `diperbarui ${Math.floor(diff / MINUTE_MS)} mnt lalu`;
  if (diff < DAY_MS) return `diperbarui ${Math.floor(diff / HOUR_MS)} jam lalu`;
  return `diperbarui ${Math.floor(diff / DAY_MS)} hari lalu`;
}

/**
 * Determine severity level for a quota window bar: normal, warning (<20%), or danger (0% / rejected / blocked).
 * @param {import('../core/quota.js').QuotaWindow|null|undefined} win
 * @returns {'normal'|'warning'|'danger'}
 */
export function quotaBarLevel(win) {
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
export function createQuotaBar(win, opts = {}) {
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
export function getAgentFiveHourWindow(quota, agentId, modelId = '') {
  if (!quota?.groups?.length) return null;
  const group = agentId === 'agy' ? selectAgyGroup(quota, modelId) : quota.groups[0];
  if (!group?.windows?.length) return null;
  const win = group.windows.find((w) => w.kind === '5h') ?? group.windows[0];
  return win ? { group, window: win } : null;
}

/**
 * Format compact summary text for the model menu header, e.g. "sisa 85% · reset 14:30".
 * @param {import('../core/quota.js').QuotaWindow|null|undefined} win
 * @param {number} [now=Date.now()]
 * @returns {string}
 */
export function formatQuotaSummary(win, now = Date.now()) {
  if (!win) return 'Kuota belum diketahui';
  const reset = formatResetTime(win.resetsAt, now);
  if (win.remaining === null) {
    if (isExhaustedStatus(win.status)) {
      return reset ? `Kuota habis · reset ${reset}` : 'Kuota habis';
    }
    return reset ? `reset ${reset}` : 'Kuota belum diketahui';
  }
  const pct = Math.max(0, Math.min(100, Math.round(win.remaining * 100)));
  return reset ? `sisa ${pct}% · reset ${reset}` : `sisa ${pct}%`;
}

/**
 * Open the floating quota details popover anchored to a button (e.g. sidebar footer).
 * @param {ReturnType<import('./popover.js').createPopover>} popover
 * @param {{
 *   anchor: HTMLElement,
 *   getSnapshot: () => import('../core/quota.js').QuotaSnapshot,
 *   onRefresh?: () => void,
 *   now?: () => number,
 * }} opts
 * @returns {{ refresh: () => void } | null}
 */
export function openQuotaPopover(popover, opts) {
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
    title.textContent = 'Sisa kuota';

    const refreshBtn = document.createElement('button');
    refreshBtn.type = 'button';
    refreshBtn.className = 'quota-refresh-btn';
    refreshBtn.setAttribute('aria-label', 'Segarkan kuota');
    refreshBtn.title = 'Segarkan kuota';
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
        updatedEl.textContent = formatUpdatedAgo(quota.updatedAt, currentNow);
        agentHead.appendChild(updatedEl);
      }
      section.appendChild(agentHead);

      if (!quota?.groups?.length) {
        const empty = document.createElement('div');
        empty.className = 'quota-empty';
        empty.textContent = 'Kuota belum diketahui';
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

            const kindLabel = win.kind === '5h' ? '5 jam' : 'Mingguan';
            const kindEl = document.createElement('span');
            kindEl.className = 'quota-window-kind';
            kindEl.textContent = kindLabel;

            const valueEl = document.createElement('span');
            valueEl.className = 'quota-window-value';
            const pctText = win.remaining !== null
              ? `${Math.max(0, Math.min(100, Math.round(win.remaining * 100)))}%`
              : (isExhaustedStatus(win.status) ? '0%' : '—');
            const resetText = formatResetTime(win.resetsAt, currentNow);
            valueEl.textContent = resetText ? `${pctText} · reset ${resetText}` : pctText;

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

  const opened = popover.openCustom({
    anchor,
    content: body,
    className: 'popover-quota',
    role: 'dialog',
    label: 'Rincian sisa kuota',
    align: 'left',
    preferAbove: true,
    minWidth: 300,
    estimatedHeight: 340,
  });

  if (!opened) return null;

  return {
    refresh() {
      if (!popover.isOpen(anchor)) return;
      renderContent();
      popover.reposition({ anchor, align: 'left', preferAbove: true, minWidth: 300 });
    },
  };
}
