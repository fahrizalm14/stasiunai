// Topbar context usage pill and compact popover for the active agent session.

export const CONTEXT_WARN_TOKENS = 60_000;
export const CONTEXT_HIGH_TOKENS = 120_000;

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
  const window = usage.contextWindow > 0 ? usage.contextWindow : null;
  const percent = window ? Math.min(100, Math.round((tokens / window) * 100)) : null;
  const level = tokens >= CONTEXT_HIGH_TOKENS || (percent !== null && percent >= 80)
    ? 'high'
    : tokens >= CONTEXT_WARN_TOKENS || (percent !== null && percent >= 50)
      ? 'warn'
      : 'normal';
  return { tokens, window, percent, level, usage };
}

/**
 * Mount the topbar context indicator and popover menu.
 * @param {HTMLElement} container
 * @param {{
 *   popover: { open: (anchor: HTMLElement, content: HTMLElement) => void, close?: () => void },
 *   onCompact: (conv: import('./state.js').Conversation) => Promise<void>,
 * }} handlers
 */
export function createContextMeter(container, { popover, onCompact }) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'context-meter-btn';
  button.hidden = true;
  button.setAttribute('aria-haspopup', 'dialog');
  container.replaceChildren(button);

  /** @type {import('./state.js').Conversation | null} */
  let currentConv = null;
  let compacting = false;

  function buildPopover(conv, stats) {
    const panel = document.createElement('div');
    panel.className = 'context-popover';

    const title = document.createElement('div');
    title.className = 'context-popover-title';
    title.textContent = 'Konteks sesi aktif';

    const fmt = n => n.toLocaleString('id-ID');
    const summary = document.createElement('div');
    summary.className = 'context-popover-stat';
    summary.textContent = stats.window
      ? `${fmt(stats.tokens)} / ${fmt(stats.window)} token (${stats.percent}%)`
      : `${fmt(stats.tokens)} token masuk pada giliran terakhir`;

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

    panel.append(title, summary, details, hint, action);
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
      minWidth: 260,
      estimatedHeight: 190,
    });
  });

  /** @param {import('./state.js').Conversation | null} conv */
  function render(conv) {
    currentConv = conv;
    const stats = activeSessionContext(conv);
    if (!stats) {
      button.hidden = true;
      button.textContent = '';
      delete button.dataset.level;
      return;
    }
    const label = stats.window
      ? `${formatCompactTokens(stats.tokens)} / ${formatCompactTokens(stats.window)} · ${stats.percent}%`
      : `${formatCompactTokens(stats.tokens)} konteks`;
    button.hidden = false;
    button.dataset.level = stats.level;
    if (button.textContent !== label) button.textContent = label;
    button.title = 'Lihat rincian konteks atau padatkan sesi';
    button.setAttribute('aria-label', `Konteks sesi ${label}`);
  }

  return { render };
}
