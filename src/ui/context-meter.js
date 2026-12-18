// Topbar context usage progress bar and compact popover for the active agent session.

export const CONTEXT_WARN_TOKENS = 60_000;
export const CONTEXT_HIGH_TOKENS = 120_000;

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

/** A usage record that carries any token count, so the meter can show something for it. */
function hasUsage(usage) {
  return Boolean(usage) && ((usage.inputTokens ?? 0) > 0 || (usage.outputTokens ?? 0) > 0 || (usage.contextTokens ?? 0) > 0);
}

/**
 * Index of the last divider that starts a fresh session for the active agent: a compaction, or a
 * switch into this agent. Usage recorded before it belongs to a session that no longer exists.
 * @param {import('./state.js').Conversation} conv
 */
function sessionBoundary(conv) {
  return conv.messages.findLastIndex(msg => msg.role === 'divider'
    && (msg.toAgent === conv.activeAgent || (msg.kind === 'compact' && !msg.toAgent)));
}

/**
 * Active session context from the latest finished turn of the active agent after the session boundary.
 * Only `contextTokens` (the last request's size) counts as active context. Cumulative turn input is
 * never used as a stand-in: when the CLI does not report context size, `known` is false.
 * @param {import('./state.js').Conversation | null} conv
 */
export function activeSessionContext(conv) {
  if (!conv?.messages?.length) return null;
  const boundary = sessionBoundary(conv);
  const slice = conv.messages.slice(boundary + 1);
  const last = slice.findLast(msg =>
    msg.role === 'assistant'
    && msg.agent === conv.activeAgent
    && msg.status !== 'streaming'
    && hasUsage(msg.usage));
  if (!last?.usage) return null;
  const { usage } = last;
  const window = usage.contextWindow > 0 ? usage.contextWindow : defaultContextWindow(conv.activeAgent, last.model || conv.activeModel);
  if (!(usage.contextTokens > 0)) {
    const previous = slice.slice(0, slice.indexOf(last)).findLast(msg =>
      msg.role === 'assistant' && msg.agent === conv.activeAgent && msg.status !== 'streaming'
      && msg.usage?.contextTokens > 0);
    return { known: false, tokens: null, window, ratio: 0, percent: 0, level: 'normal', usage,
      previousTokens: previous?.usage.contextTokens };
  }
  const tokens = usage.contextTokens;
  const ratio = Math.min(1, Math.max(0, tokens / window));
  const percent = Math.min(100, Math.max(1, Math.round(ratio * 100)));
  const level = tokens >= CONTEXT_HIGH_TOKENS || percent >= 80
    ? 'high'
    : tokens >= CONTEXT_WARN_TOKENS || percent >= 50
      ? 'warn'
      : 'normal';
  return { known: true, tokens, window, ratio, percent, level, usage };
}

/**
 * Turn totals split into new input, cache reads, cache writes and output. Totals cover every request
 * in the turn, so they are not the size of the active context.
 * @param {{ inputTokens?: number, outputTokens?: number, cacheWriteTokens?: number, cacheReadTokens?: number, thinkingTokens?: number }} usage
 */
export function turnBreakdown(usage) {
  const totalIn = usage.inputTokens ?? 0;
  const cacheWrite = usage.cacheWriteTokens ?? null;
  const cacheRead = usage.cacheReadTokens ?? null;
  return {
    totalIn,
    fresh: cacheWrite === null || cacheRead === null ? null : Math.max(0, totalIn - cacheWrite - cacheRead),
    cacheWrite,
    cacheRead,
    output: usage.outputTokens ?? 0,
    thinking: usage.thinkingTokens ?? 0,
  };
}

/**
 * Mount the topbar context indicator and popover menu.
 * @param {HTMLElement} container
 * @param {{
 *   popover: { openCustom: (opts: any) => boolean, close?: () => void },
 *   onCompact: (conv: import('./state.js').Conversation, options?: any) => Promise<void>,
 * }} handlers
 */
export function createContextMeter(container, { popover, onCompact }) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'context-meter-btn';
  button.hidden = true;
  button.setAttribute('aria-haspopup', 'dialog');

  const track = document.createElement('span');
  track.className = 'context-progress-bar context-meter-track';
  track.setAttribute('aria-hidden', 'true');
  const fill = document.createElement('span');
  fill.className = 'context-progress-fill';
  track.append(fill);
  const labelEl = document.createElement('span');
  labelEl.className = 'context-meter-label';
  button.append(track, labelEl);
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
    pct.dataset.level = stats.known ? stats.level : 'unknown';
    pct.textContent = stats.known ? `${stats.percent}%` : '—';
    header.append(title, pct);

    const bar = document.createElement('div');
    bar.className = 'context-progress-bar';
    bar.setAttribute('role', 'progressbar');
    bar.setAttribute('aria-valuemin', '0');
    bar.setAttribute('aria-valuemax', '100');
    bar.setAttribute('aria-label', 'Pemakaian konteks sesi');
    if (stats.known) bar.setAttribute('aria-valuenow', String(stats.percent));
    const fill = document.createElement('div');
    fill.className = 'context-progress-fill';
    fill.dataset.level = stats.known ? stats.level : 'unknown';
    fill.style.width = `${stats.known ? Math.max(2, stats.percent) : 0}%`;
    bar.append(fill);

    const fmt = n => n.toLocaleString('id-ID');
    const summary = document.createElement('div');
    summary.className = 'context-popover-stat';
    summary.textContent = stats.known
      ? `Konteks aktif: ${fmt(stats.tokens)} / ${fmt(stats.window)} token`
      : stats.previousTokens
        ? `Konteks aktif belum diketahui. Pengukuran giliran sebelumnya: ${fmt(stats.previousTokens)} token; ukuran saat ini dapat berbeda.`
        : 'Konteks belum diketahui: CLI ini tidak melaporkan ukuran konteks aktif.';

    const details = document.createElement('div');
    details.className = 'context-popover-details';
    const b = turnBreakdown(stats.usage);
    const lines = [];
    if (b.totalIn > 0) {
      const display = count => count === null ? 'tidak diketahui' : fmt(count);
      const hitRate = b.cacheRead === null ? '' : ` (${Math.round((b.cacheRead / b.totalIn) * 100)}%)`;
      const label = stats.usage.usageScope === 'session' ? 'Total sesi' : 'Total giliran terakhir (semua permintaan)';
      lines.push(`${label}: ${fmt(b.totalIn)} masuk`);
      lines.push(`Baru: ${display(b.fresh)} · Baca cache: ${display(b.cacheRead)}${hitRate} · Tulis cache: ${display(b.cacheWrite)}`);
    }
    if (b.output > 0) lines.push(`Keluaran: ${fmt(b.output)} token`);
    if (b.thinking > 0) lines.push(`Penalaran: ${fmt(b.thinking)} token (sudah termasuk keluaran)`);
    details.textContent = lines.join('\n');
    details.hidden = !lines.length;

    const hint = document.createElement('p');
    hint.className = 'context-popover-hint';
    hint.textContent = !stats.known
      ? 'Padatkan manual jika percakapan terasa panjang. Sesi baru menerima ringkasan, status kerja, dan konteks pesan terbaru.'
      : stats.level !== 'normal'
        ? 'Konteks mulai besar. Pemadatan memakai ringkasan untuk memulai sesi baru.'
        : 'Padatkan untuk memulai sesi baru dengan ringkasan, status kerja, dan konteks pesan terbaru.';

    const action = document.createElement('button');
    action.type = 'button';
    action.className = 'context-compact-btn';
    action.textContent = compacting ? 'Memadatkan…' : 'Padatkan konteks';
    action.disabled = compacting || conv.running || !conv.persisted;
    const progress = document.createElement('p');
    progress.className = 'context-compact-progress context-popover-hint';
    progress.setAttribute('role', 'status');
    progress.hidden = true;
    const compactBar = document.createElement('progress');
    compactBar.className = 'context-compact-bar';
    compactBar.setAttribute('aria-label', 'Progress pemadatan konteks');
    compactBar.hidden = true;
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.textContent = 'Batalkan pemadatan';
    cancel.hidden = true;
    let controller;
    cancel.addEventListener('click', () => {
      controller?.abort();
      cancel.disabled = true;
      progress.textContent = 'Menghentikan pemadatan…';
    });
    action.addEventListener('click', async () => {
      if (compacting || conv.running || !conv.persisted) return;
      compacting = true;
      action.disabled = true;
      action.textContent = 'Memadatkan…';
      controller = new AbortController();
      progress.hidden = false;
      compactBar.removeAttribute('value');
      compactBar.hidden = false;
      progress.textContent = 'Menyiapkan riwayat… Tiap bagian dapat memerlukan hingga 90 detik.';
      cancel.hidden = false;
      cancel.disabled = false;
      try {
        await onCompact(conv, {
          signal: controller.signal,
          onProgress({ current, total }) {
            if (controller.signal.aborted) return;
            compactBar.setAttribute('max', String(total));
            compactBar.setAttribute('value', String(current - 1));
            progress.textContent = `Merangkum bagian ${current} dari ${total}… Tiap bagian dapat memerlukan hingga 90 detik.`;
          },
        });
        popover.close?.();
      } finally {
        compacting = false;
        action.disabled = conv.running || !conv.persisted;
        action.textContent = 'Padatkan konteks';
        cancel.hidden = true;
        progress.hidden = true;
        compactBar.hidden = true;
        render(currentConv);
      }
    });

    panel.append(header, bar, summary, details, hint, action, compactBar, progress, cancel);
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
    button.hidden = false;
    fill.style.width = `${stats.known ? stats.percent : 0}%`;
    fill.dataset.level = stats.level;
    if (!stats.known) {
      button.dataset.level = 'unknown';
      if (labelEl.textContent !== '—') labelEl.textContent = '—';
      button.title = 'Ukuran konteks aktif belum diketahui dari CLI ini — klik untuk rincian atau padatkan';
      button.setAttribute('aria-label', 'Konteks sesi belum diketahui');
      return;
    }
    const label = `${formatCompactTokens(stats.tokens)} · ${stats.percent}%`;
    button.dataset.level = stats.level;
    if (labelEl.textContent !== label) labelEl.textContent = label;
    button.title = `Konteks sesi: ${stats.tokens.toLocaleString('id-ID')} / ${stats.window.toLocaleString('id-ID')} token (${stats.percent}%) — klik untuk rincian atau padatkan`;
    button.setAttribute('aria-label', `Konteks sesi ${label}`);
  }

  return { render };
}
