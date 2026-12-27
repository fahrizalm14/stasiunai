import { promptEstimates } from './prompt-estimate.js';
import { panelLabel, refreshPanelLabels } from './panel-language.js';
import { getLocale, onLocaleChange, t } from '../core/i18n/index.js';
import { createUiButton } from './primitives.js';
import type { AgentId, ChatMessage, Conversation } from './state.js';
// Topbar context usage progress bar and compact popover for the active agent session.

export const CONTEXT_WARN_TOKENS = 60_000;
export const CONTEXT_HIGH_TOKENS = 120_000;

export type ContextLevel = 'normal' | 'warn' | 'high';

/** Token counts a turn may report. `ChatMessage.usage` in state.ts only declares the input and output counts. */
export interface MeterUsage {
  inputTokens?: number;
  outputTokens?: number;
  cacheWriteTokens?: number;
  cacheReadTokens?: number;
  thinkingTokens?: number;
  contextTokens?: number;
  contextWindow?: number;
  usageScope?: string;
}

/** Input shape for {@link turnBreakdown}; every field is optional. `null` means the adapter did not report it. */
export interface TurnUsageInput {
  inputTokens?: number;
  outputTokens?: number;
  cacheWriteTokens?: number | null;
  cacheReadTokens?: number | null;
  thinkingTokens?: number | null;
}

/** Context stats for the active session. `known` is false when the CLI did not report the context size. */
export type SessionContext =
  | {
    known: false;
    tokens: null;
    window: number;
    ratio: 0;
    percent: 0;
    level: 'normal';
    usage: MeterUsage;
    previousTokens: number | undefined;
  }
  | {
    known: true;
    tokens: number;
    window: number;
    ratio: number;
    percent: number;
    level: ContextLevel;
    usage: MeterUsage;
    /** Only set when the context size is unknown; declared here so the field reads on the whole union. */
    previousTokens?: undefined;
  };

export interface TurnBreakdown {
  totalIn: number;
  fresh: number | null;
  cacheWrite: number | null;
  cacheRead: number | null;
  output: number;
  thinking: number;
}

export interface CompactProgress {
  current: number;
  total: number;
}

export interface CompactOptions {
  signal: AbortSignal;
  onProgress: (progress: CompactProgress) => void;
}

/** The subset of the popover controller the meter uses. */
export interface ContextPopover {
  openCustom(opts: {
    anchor: HTMLElement;
    content: HTMLElement;
    className: string;
    role: string;
    label: string;
    onClose: () => void;
    align: 'left' | 'right';
    preferAbove: boolean;
    minWidth: number;
    estimatedHeight: number;
  }): boolean;
  close?: () => void;
  panel?: HTMLElement;
}

export interface ContextMeterHandlers {
  popover: ContextPopover;
  onCompact: (conv: Conversation, options?: CompactOptions) => Promise<void>;
}

export interface ContextMeter {
  render(conv: Conversation | null): void;
}

interface OpenContext {
  panel: HTMLElement;
  conv: Conversation;
  agent: AgentId;
  usage: MeterUsage;
}

/**
 * Fallback context window when the CLI does not report one explicitly.
 */
export function defaultContextWindow(agent: string, model = ''): number {
  const id = String(model || '').toLowerCase();
  if (agent === 'agy') return /claude/.test(id) ? 200_000 : 1_000_000;
  if (agent === 'codex') return 200_000;
  return 200_000;
}

/**
 * Format a token count compactly for the topbar badge (e.g. 42K, 1,2M).
 */
export function formatCompactTokens(count: number): string {
  if (!Number.isFinite(count) || count <= 0) return '0';
  if (count >= 1_000_000) {
    const m = count / 1_000_000;
    return `${(m >= 10 ? Math.round(m) : Math.round(m * 10) / 10).toLocaleString(getLocale())}M`;
  }
  if (count >= 1_000) {
    const k = count / 1_000;
    return `${(k >= 10 ? Math.round(k) : Math.round(k * 10) / 10).toLocaleString(getLocale())}K`;
  }
  return count.toLocaleString(getLocale());
}

/**
 * Usage fields of a message, typed for the meter. The cast is needed because
 * `ChatMessage.usage` in state.ts does not declare the context fields yet.
 */
function usageOf(msg: ChatMessage | undefined): MeterUsage | null {
  return msg?.usage ? (msg.usage as MeterUsage) : null;
}

/** A usage record that carries any token count, so the meter can show something for it. */
function hasUsage(usage: MeterUsage | null): usage is MeterUsage {
  return Boolean(usage) && ((usage?.inputTokens ?? 0) > 0 || (usage?.outputTokens ?? 0) > 0 || (usage?.contextTokens ?? 0) > 0);
}

/**
 * Index of the last divider that starts a fresh session for the active agent: a compaction, or a
 * switch into this agent. Usage recorded before it belongs to a session that no longer exists.
 */
function sessionBoundary(conv: Conversation): number {
  return conv.messages.findLastIndex(msg => msg.role === 'divider'
    && (msg.toAgent === conv.activeAgent || (msg.kind === 'compact' && !msg.toAgent)));
}

/**
 * Active session context from the latest finished turn of the active agent after the session boundary.
 * Only `contextTokens` (the last request's size) counts as active context. Cumulative turn input is
 * never used as a stand-in: when the CLI does not report context size, `known` is false.
 */
export function activeSessionContext(conv: Conversation | null): SessionContext | null {
  if (!conv?.messages?.length) return null;
  const boundary = sessionBoundary(conv);
  const slice = conv.messages.slice(boundary + 1);
  const last = slice.findLast(msg =>
    msg.role === 'assistant'
    && msg.agent === conv.activeAgent
    && msg.status !== 'streaming'
    && hasUsage(usageOf(msg)));
  const usage = usageOf(last);
  if (!last || !usage) return null;
  const declaredWindow = usage.contextWindow ?? 0;
  const window = declaredWindow > 0 ? declaredWindow : defaultContextWindow(conv.activeAgent, last.model || conv.activeModel);
  const contextTokens = usage.contextTokens ?? 0;
  if (!(contextTokens > 0)) {
    const previous = slice.slice(0, slice.indexOf(last)).findLast(msg =>
      msg.role === 'assistant' && msg.agent === conv.activeAgent && msg.status !== 'streaming'
      && (usageOf(msg)?.contextTokens ?? 0) > 0);
    return { known: false, tokens: null, window, ratio: 0, percent: 0, level: 'normal', usage,
      previousTokens: usageOf(previous)?.contextTokens };
  }
  const tokens = contextTokens;
  const ratio = Math.min(1, Math.max(0, tokens / window));
  const percent = Math.min(100, Math.max(1, Math.round(ratio * 100)));
  const level: ContextLevel = tokens >= CONTEXT_HIGH_TOKENS || percent >= 80
    ? 'high'
    : tokens >= CONTEXT_WARN_TOKENS || percent >= 50
      ? 'warn'
      : 'normal';
  return { known: true, tokens, window, ratio, percent, level, usage };
}

/**
 * Turn totals split into new input, cache reads, cache writes and output. Totals cover every request
 * in the turn, so they are not the size of the active context.
 */
export function turnBreakdown(usage: TurnUsageInput): TurnBreakdown {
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

interface DetailRowOptions {
  note?: string;
  sub?: boolean;
  divider?: boolean;
}

function appendDetailRow(list: HTMLElement, label: string, value: string, { note = '', sub = false, divider = false }: DetailRowOptions = {}) {
  const row = document.createElement('div');
  row.className = 'context-detail-row';
  if (sub) row.classList.add('is-sub');
  if (divider) row.classList.add('is-divider');
  const dt = document.createElement('dt');
  dt.className = 'context-detail-label';
  const nameEl = document.createElement('span');
  nameEl.className = 'context-detail-name';
  nameEl.textContent = label;
  dt.append(nameEl);
  if (note) {
    const subEl = document.createElement('span');
    subEl.className = 'context-detail-note';
    subEl.textContent = note;
    dt.append(subEl);
  }
  const dd = document.createElement('dd');
  dd.className = 'context-detail-val';
  dd.textContent = value;
  row.append(dt, dd);
  list.append(row);
}

/**
 * Mount the topbar context indicator and popover menu.
 */
export function createContextMeter(container: HTMLElement, { popover, onCompact }: ContextMeterHandlers): ContextMeter {
  const button = createUiButton({ variant: 'custom', className: 'context-meter-btn' });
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

  let currentConv: Conversation | null = null;
  let compacting = false;
  let openContext: OpenContext | null = null;

  function buildPopover(conv: Conversation, stats: SessionContext) {
    const panel = document.createElement('div');
    panel.className = 'context-popover';

    const header = document.createElement('div');
    header.className = 'context-popover-header';
    const title = document.createElement('div');
    title.className = 'context-popover-title';
    panelLabel(title, 'textContent', 'extra.localization.22');
    header.append(title);

    const bar = document.createElement('div');
    bar.className = 'context-progress-bar';
    bar.setAttribute('role', 'progressbar');
    bar.setAttribute('aria-valuemin', '0');
    bar.setAttribute('aria-valuemax', '100');
    panelLabel(bar, 'aria-label', 'extra.localization.23');
    if (stats.known) bar.setAttribute('aria-valuenow', String(stats.percent));
    const fill = document.createElement('div');
    fill.className = 'context-progress-fill';
    fill.dataset.level = stats.known ? stats.level : 'unknown';
    fill.style.width = `${stats.known ? stats.percent : 0}%`;
    bar.append(fill);

    const fmt = (n: number) => n.toLocaleString(getLocale());
    const summary = document.createElement('div');
    summary.className = 'context-popover-stat';
    const details = document.createElement('div');
    details.className = 'context-popover-details';
    const hint = document.createElement('p');
    hint.className = 'context-popover-hint';

    function translateDetails() {
      summary.textContent = stats.known
        ? t('extra.dynamic.7', { tokens: fmt(stats.tokens), window: fmt(stats.window) })
        : stats.previousTokens
          ? t('followup.dynamic.6', { count: fmt(stats.previousTokens) })
          : t('extra.localization.24');
      const b = turnBreakdown(stats.usage);
      const list = document.createElement('dl');
      list.className = 'context-detail-list';
      if (b.totalIn > 0) {
        const display = (count: number | null) => count === null ? t('extra.localization.25') : fmt(count);
        const hitRate = b.cacheRead === null ? '' : ` (${Math.round((b.cacheRead / b.totalIn) * 100)}%)`;
        const isSession = stats.usage.usageScope === 'session';
        appendDetailRow(list, t(isSession ? 'context.row.session_total' : 'context.row.last_turn'), fmt(b.totalIn), {
          note: isSession ? '' : t('context.row.last_turn_note'),
        });
        appendDetailRow(list, t('context.row.fresh'), display(b.fresh), { sub: true });
        appendDetailRow(list, t('context.row.cache_read'), `${display(b.cacheRead)}${hitRate}`, { sub: true });
        appendDetailRow(list, t('context.row.cache_write'), display(b.cacheWrite), { sub: true });
        if ((b.cacheRead ?? 0) > 0 && b.fresh !== null && b.cacheWrite !== null) {
          appendDetailRow(list, t('context.row.non_cached'), fmt(b.fresh + b.cacheWrite), {
            note: t('context.row.non_cached_note'),
            sub: true,
          });
        }
      }
      if (b.output > 0) {
        appendDetailRow(list, t('context.row.output'), fmt(b.output), { divider: b.totalIn > 0 });
      }
      if (b.thinking > 0) {
        appendDetailRow(list, t('context.row.reasoning'), fmt(b.thinking), {
          note: t('context.row.reasoning_note'),
          sub: true,
          divider: b.totalIn > 0 && !(b.output > 0),
        });
      }
      const estimate = promptEstimates.get(stats.usage);
      if (estimate) {
        appendDetailRow(list, t('context.prompt.total'), fmt(estimate.total), { divider: true });
        for (const [key, count] of Object.entries(estimate.parts)) {
          if (count > 0) appendDetailRow(list, t(`context.prompt.${key}`), fmt(count), { sub: true });
        }
      }
      details.replaceChildren(list);
      details.hidden = !list.children.length;
      hint.textContent = !stats.known
        ? t('extra.localization.26')
        : stats.level !== 'normal'
          ? t('extra.localization.27')
          : t('extra.localization.28');
    }
    translateDetails();

    const action = createUiButton({
      variant: 'primary',
      size: 'sm',
      className: 'context-compact-btn',
    });
    panelLabel(action, 'textContent', compacting ? 'extra.localization.29' : 'extra.localization.30');
    action.disabled = compacting || conv.running || !conv.persisted;
    const progress = document.createElement('p');
    progress.className = 'context-compact-progress context-popover-hint';
    progress.setAttribute('role', 'status');
    progress.hidden = true;
    const compactBar = document.createElement('progress');
    compactBar.className = 'context-compact-bar';
    panelLabel(compactBar, 'aria-label', 'extra.localization.31');
    compactBar.hidden = true;
    const cancel = createUiButton({
      variant: 'secondary',
      size: 'sm',
      className: 'context-cancel-btn',
    });
    panelLabel(cancel, 'textContent', 'extra.localization.32');
    cancel.hidden = true;
    let controller: AbortController | undefined;
    cancel.addEventListener('click', () => {
      controller?.abort();
      cancel.disabled = true;
      panelLabel(progress, 'textContent', 'extra.localization.33');
    });
    action.addEventListener('click', async () => {
      if (compacting || conv.running || !conv.persisted) return;
      compacting = true;
      action.disabled = true;
      panelLabel(action, 'textContent', 'extra.localization.29');
      const abort = new AbortController();
      controller = abort;
      progress.hidden = false;
      compactBar.removeAttribute('value');
      compactBar.hidden = false;
      panelLabel(progress, 'textContent', 'extra.localization.34');
      cancel.hidden = false;
      cancel.disabled = false;
      try {
        await onCompact(conv, {
          signal: abort.signal,
          onProgress({ current, total }) {
            if (abort.signal.aborted) return;
            compactBar.setAttribute('max', String(total));
            compactBar.setAttribute('value', String(current - 1));
            panelLabel(progress, 'textContent', 'followup.dynamic.10', { current, total });
          },
        });
        if (openContext?.panel === panel) popover.close?.();
      } finally {
        compacting = false;
        action.disabled = conv.running || !conv.persisted;
        panelLabel(action, 'textContent', 'extra.localization.30');
        cancel.hidden = true;
        progress.hidden = true;
        compactBar.hidden = true;
        render(currentConv);
      }
    });

    panel.append(header, summary, bar, details, hint, action, compactBar, progress, cancel);
    return {
      panel,
      translate() {
        translateDetails();
        refreshPanelLabels(panel);
      },
    };
  }

  button.addEventListener('click', () => {
    const stats = activeSessionContext(currentConv);
    if (!currentConv || !stats) return;
    const conv = currentConv;
    const { panel, translate } = buildPopover(conv, stats);
    const ownerDocument = document;
    let stopTranslation: (() => void) | undefined;
    const opened = popover.openCustom({
      anchor: button,
      content: panel,
      className: 'popover-context',
      role: 'dialog',
      label: t('extra.localization.22'),
      onClose: () => {
        if (openContext?.panel === panel) openContext = null;
        stopTranslation?.();
      },
      align: 'right',
      preferAbove: false,
      minWidth: 270,
      estimatedHeight: 250,
    });
    if (opened) openContext = { panel, conv, agent: conv.activeAgent, usage: stats.usage };
    if (opened) stopTranslation = onLocaleChange(() => {
      if (globalThis.document !== ownerDocument) {
        stopTranslation?.();
        return;
      }
      translate();
      popover.panel?.setAttribute('aria-label', t('extra.localization.22'));
    });
  });

  function render(conv: Conversation | null) {
    currentConv = conv;
    const stats = activeSessionContext(conv);
    if (openContext && (openContext.conv !== conv || openContext.agent !== conv?.activeAgent
      || openContext.usage !== stats?.usage)) popover.close?.();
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
      button.title = t('extra.localization.35');
      button.setAttribute('aria-label', t('extra.localization.36'));
      return;
    }
    const label = formatCompactTokens(stats.tokens);
    button.dataset.level = stats.level;
    if (labelEl.textContent !== label) labelEl.textContent = label;
    button.title = t('context.tooltip', { used: stats.tokens.toLocaleString(getLocale()), window: stats.window.toLocaleString(getLocale()) });
    button.setAttribute('aria-label', t('context.summary_aria', { label }));
  }

  return { render };
}
