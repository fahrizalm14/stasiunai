// Topbar context usage progress ring and compact popover for the active agent session.

export const CONTEXT_WARN_TOKENS = 60_000;
export const CONTEXT_HIGH_TOKENS = 120_000;

const SVG_NS = 'http://www.w3.org/2000/svg';
const RING_RADIUS = 6;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

/**
 * Fallback context window when the CLI does not report one explicitly.
 * @param {string} agent
 * @param {string} [model]
 * @returns {number}
 */
export function defaultContextWindow(agent, model = '') {
  const id = String(model || '').toLowerCase();
  if (agent === 'agy') return /claude/.test(id) ? 200_000 : 1_000_000;
  if (agent === 'codex') return 200_000;
  return 200_000;
}

/**
 * Format a token count compactly for the topbar badge (e.g. 42K, 1,2M).
 * @param {number} count
 * @returns {string}
 */
export function formatCompactTokens(count) {
  if (!Number.isFinite(count) || count <= 0) return '0';
  if (count >= 1_000_000) {
    const m = count / 1_000_000;
    return `${(m >= 10 ? Math.round(m) : Math.round(m * 10) / 10).toLocaleString('id-ID')}M`;
  }
  if (count >= 1_000) {
    const k = count / 1_000;
    return `${(k >= 10 ? Math.round(k) : Math.round(k * 10) / 10).toLocaleString('id-ID')}K`;
  }
  return count.toLocaleString('id-ID');
}

/**
 * Compute active session context stats from the latest assistant turn of the active agent
 * after any compact divider.
 * @param {import('./state.js').Conversation | null} conv
 */
export function activeSessionContext(conv) {
  if (!conv?.messages?.length) return null;
  const lastCompact = conv.messages.findLastIndex(msg => msg.role === 'divider' && msg.kind === 'compact');
  const slice = lastCompact >= 0 ? conv.messages.slice(lastCompact + 1) : conv.messages;
  const last = slice.findLast(msg =>
    msg.role === 'assistant'
    && msg.agent === conv.activeAgent
    && msg.status !== 'streaming'
    && msg.usage
    && ((msg.usage.contextTokens ?? msg.usage.inputTokens ?? 0) > 0));
  if (!last?.usage) return null;
  const { usage } = last;
  const tokens = usage.contextTokens ?? usage.inputTokens ?? 0;
  const window = usage.contextWindow > 0 ? usage.contextWindow : defaultContextWindow(conv.activeAgent, last.model || conv.activeModel);
  const ratio = Math.min(1, Math.max(0, tokens / window));
  const percent = Math.min(100, Math.max(tokens > 0 ? 1 : 0, Math.round(ratio * 100)));
  const level = tokens >= CONTEXT_HIGH_TOKENS || percent >= 80
    ? 'high'
    : tokens >= CONTEXT_WARN_TOKENS || percent >= 50
      ? 'warn'
      : 'normal';
  return { tokens, window, ratio, percent, level, usage };
}

function createProgressRing() {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('class', 'context-ring');
  svg.classList?.add('context-ring');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('width', '14');
  svg.setAttribute('height', '14');
  svg.setAttribute('aria-hidden', 'true');

  const track = document.createElementNS(SVG_NS, 'circle');
  track.setAttribute('class', 'context-ring-track');
  track.setAttribute('cx', '8');
  track.setAttribute('cy', '8');
  track.setAttribute('r', String(RING_RADIUS));

  const fill = document.createElementNS(SVG_NS, 'circle');
  fill.setAttribute('class', 'context-ring-fill');
  fill.setAttribute('cx', '8');
  fill.setAttribute('cy', '8');
  fill.setAttribute('r', String(RING_RADIUS));
  fill.setAttribute('stroke-dasharray', RING_CIRCUMFERENCE.toFixed(2));
  fill.setAttribute('stroke-dashoffset', RING_CIRCUMFERENCE.toFixed(2));

  svg.append(track, fill);
  return {
    el: svg,
    set(ratio) {
      const offset = RING_CIRCUMFERENCE * (1 - Math.min(1, Math.max(0.02, ratio)));
      fill.setAttribute('stroke-dashoffset', offset.toFixed(2));
    },
  };
}

/**
 * Mount the topbar context indicator and popover menu.
 * @param {HTMLElement} container
 * @param {{
 *   popover: { openCustom: (opts: any) => boolean, close?: () => void },
 *   onCompact: (conv: import('./state.js').Conversation) => Promise<void>,
 * }} handlers
 */
export function createContextMeter(container, { popover, onCompact }) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'context-meter-btn';
  button.hidden = true;
  button.setAttribute('aria-haspopup', 'dialog');

  const ring = createProgressRing();
  const labelEl = document.createElement('span');
  labelEl.className = 'context-meter-label';
  button.append(ring.el, labelEl);
  container.replaceChildren(button);

  /** @type {import('./state.js').Conversation | null} */
  let currentConv = null;
  let compacting = false;

  function buildPopover(conv, stats) {
    const panel = document.createElement('div');
    panel.className = 'context-popover';

    const header = document.createElement('div');
    header.className = 'context-popover-header';
    const title = document.createElement('div');
    title.className = 'context-popover-title';
    title.textContent = 'Konteks sesi aktif';
    const pct = document.createElement('span');
    pct.className = 'context-popover-pct';
    pct.dataset.level = stats.level;
    pct.textContent = `${stats.percent}%`;
    header.append(title, pct);

    const bar = document.createElement('div');
    bar.className = 'context-progress-bar';
    bar.setAttribute('role', 'progressbar');
    bar.setAttribute('aria-valuemin', '0');
    bar.setAttribute('aria-valuemax', '100');
    bar.setAttribute('aria-valuenow', String(stats.percent));
    const fill = document.createElement('div');
    fill.className = 'context-progress-fill';
    fill.dataset.level = stats.level;
    fill.style.width = `${Math.max(2, stats.percent)}%`;
    bar.append(fill);

    const fmt = n => n.toLocaleString('id-ID');
    const summary = document.createElement('div');
    summary.className = 'context-popover-stat';
    summary.textContent = `${fmt(stats.tokens)} / ${fmt(stats.window)} token`;

    const details = document.createElement('div');
    details.className = 'context-popover-details';
    const { usage } = stats;
    const cacheWrite = usage.cacheWriteTokens ?? 0;
    const cacheRead = usage.cacheReadTokens ?? 0;
    const thinking = usage.thinkingTokens ?? 0;
    const lines = [];
    if (cacheWrite > 0 || cacheRead > 0) {
      const totalIn = usage.inputTokens ?? 0;
      const fresh = Math.max(0, totalIn - cacheWrite - cacheRead);
      const hitPct = totalIn > 0 ? Math.round((cacheRead / totalIn) * 100) : 0;
      lines.push(`Baru: ${fmt(fresh)} · Tulis cache: ${fmt(cacheWrite)} · Baca cache: ${fmt(cacheRead)} (${hitPct}% hit)`);
    }
    if (thinking > 0) lines.push(`Penalaran: ${fmt(thinking)} token`);
    details.textContent = lines.join('\n');
    details.hidden = !lines.length;

    const hint = document.createElement('p');
    hint.className = 'context-popover-hint';
    hint.textContent = stats.level !== 'normal'
      ? 'Konteks mulai besar. Padatkan agar giliran berikutnya lebih hemat (ringkasan + status kerja + 5 pesan terakhir).'
      : 'Padatkan untuk memulai sesi baru yang lebih ringkas dengan ringkasan, status kerja, dan 5 pesan terakhir.';

    const action = document.createElement('button');
    action.type = 'button';
    action.className = 'context-compact-btn';
    action.textContent = compacting ? 'Memadatkan…' : 'Padatkan konteks';
    action.disabled = compacting || conv.running || !conv.persisted;
    action.addEventListener('click', async () => {
      if (compacting || conv.running || !conv.persisted) return;
      compacting = true;
      action.disabled = true;
      action.textContent = 'Memadatkan…';
      try {
        await onCompact(conv);
        popover.close?.();
      } finally {
        compacting = false;
        render(currentConv);
      }
    });

    panel.append(header, bar, summary, details, hint, action);
    return panel;
  }

  button.addEventListener('click', () => {
    const stats = activeSessionContext(currentConv);
    if (!currentConv || !stats) return;
    popover.openCustom({
      anchor: button,
      content: buildPopover(currentConv, stats),
      className: 'popover-context',
      role: 'dialog',
      label: 'Konteks sesi aktif',
      align: 'right',
      preferAbove: false,
      minWidth: 270,
      estimatedHeight: 210,
    });
  });

  /** @param {import('./state.js').Conversation | null} conv */
  function render(conv) {
    currentConv = conv;
    const stats = activeSessionContext(conv);
    if (!stats) {
      button.hidden = true;
      labelEl.textContent = '';
      delete button.dataset.level;
      return;
    }
    const label = `${formatCompactTokens(stats.tokens)} · ${stats.percent}%`;
    button.hidden = false;
    button.dataset.level = stats.level;
    ring.set(stats.ratio);
    if (labelEl.textContent !== label) labelEl.textContent = label;
    button.title = `Konteks sesi: ${stats.tokens.toLocaleString('id-ID')} / ${stats.window.toLocaleString('id-ID')} token (${stats.percent}%) — klik untuk rincian atau padatkan`;
    button.setAttribute('aria-label', `Konteks sesi ${label}`);
  }

  return { render };
}
