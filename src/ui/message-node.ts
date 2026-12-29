import { createUiButton } from './primitives.js';
import { skillCard } from './extensions.js';
import { getLocale, t } from '../core/i18n/index.js';
import { createMessageTimeline } from './message-timeline.js';
import { readChatAction } from '../core/chat-actions.js';
import { planPermissionKind, planPermissionRange } from '../core/permission-block.js';
import { createTurnChanges } from './turn-changes.js';
import { enableCopy } from './clipboard.js';
import { getAgentLabel } from './agents.js';
import { MISSING_SESSION_CODE } from '../core/agents/missing-session.js';
import {
  CLI_AUTH_CODE, CLI_BROKEN_CODE, CLI_MISSING_CODE, CWD_MISSING_CODE, EMPTY_RESULT_CODE, loginCommandFor,
} from '../core/agents/turn-errors.js';
import { hasTurnConnectionFailure } from '../core/turn-network.js';
import { createAgentIcon, createIcon } from './icons.js';
import { AGENT_IDS, isLimitBlocking } from '../core/limit-switch.js';
import { createImageStrip, imagePathsFromSteps, splitUploadedImages } from './message-images.js';
import { createBlockedCard, createMemoryActionCard, createQuestionCard, type TurnCardHandlers } from './turn-cards.js';
import { createChatViews, type ChatAppHandlers } from './mcp-app/chat-views.js';
import { createAnswerFiles } from './answer-files.js';
import { changedFiles } from './step-summary.js';
import { turnBreakdown } from './context-meter.js';
import { renderUserText } from './user-text.js';
import { formatDuration, formatRelativeTime } from './time.js';
import type { AgentId, AgentStep, ChatMessage } from './state.js';

/** Callbacks supplied by the chat view; each message node calls the ones it needs. */
export interface MessageNodeHandlers extends TurnCardHandlers, ChatAppHandlers {
  onRetry: (messageId: string) => void;
  retryState?: (message: ChatMessage) => 'hidden' | 'ready' | 'disabled';
  onRecoverSession?: (messageId: string) => void;
  onRecoverMcp?: (messageId: string) => Promise<boolean> | void;
  onChooseFolder?: (messageId: string) => void;
  onKeepWaiting?: (messageId: string) => void;
  onStopStalled?: (messageId: string) => void;
  onRunInBackground?: (messageId: string) => void;
  onContinueWith?: (agent: AgentId | undefined, messageId: string) => void;
  onEditMessage?: (text: string, messageId: string) => void;
  describeQuota?: (agent: AgentId | undefined, model: string | undefined) => string;
  suggestAgent?: (agent: AgentId | undefined) => string | null | undefined;
  artifactForStep?: (step: AgentStep) => string | undefined;
  onOpenArtifact?: (path: string, messageId: string) => void;
  canOpenArtifact?: () => boolean;
  onOpenChanges?: (path?: string) => void;
  onOpenTurnChanges?: (path: string, messageId: string) => void;
  onOpenLocalLink?: (href: string) => void;
  onOpenImage?: (path: string) => void;
  loadImage?: (path: string) => Promise<string>;
  displayPath?: (path: string) => string;
}

/** Handle returned for every message kind; timeline-only members are absent on user and divider rows. */
export interface MessageNodeRecord {
  el: HTMLElement;
  update: (next: ChatMessage) => void;
  revealWork?: (stepId?: string | number) => HTMLElement | undefined;
  cleanup?: () => void;
}

/** Usage fields read by the footer; cache and thinking counts come from the adapter. */
type TurnUsage = NonNullable<ChatMessage['usage']> & {
  cacheWriteTokens?: number | null;
  cacheReadTokens?: number | null;
  thinkingTokens?: number | null;
  usageScope?: string;
};

/** Fields compared on each update so unchanged finished messages skip re-rendering. */
type MessageSnapshot = Pick<ChatMessage,
  'status' | 'text' | 'answerOffset' | 'appActionError' | 'blocked' | 'mcpIssue' | 'networkIssue'
  | 'appActionStart' | 'durationMs' | 'error' | 'usage' | 'agent' | 'model' | 'effort' | 'retryContext' | 'stalled'
> & {
  steps: AgentStep[];
  limitKey: string;
  notesLen: number;
  questionKey: string;
};

const statusLabels = {
  get streaming() { return t('chat.ui.0'); },
  get done() { return t('chat.ui.1'); },
  get stopped() { return t('chat.ui.2'); },
  get error() { return t('chat.ui.3'); },
  get interrupted() { return t('chat.ui.4'); },
  get blocked() { return t('chat.ui.5'); },
};

type StatusKey = keyof typeof statusLabels;

const activityLabels = {
  get preparing() { return t('chat.ui.6'); },
  get waiting() { return t('chat.ui.7'); },
  get working() { return statusLabels.streaming; },
};

/** Guards the status lookup so only real status labels are read from the table. */
function isStatusKey(value: unknown): value is StatusKey {
  return typeof value === 'string' && Object.hasOwn(statusLabels, value);
}

function createMessageCopy(getText: () => string): HTMLSpanElement {
  const control = document.createElement('span');
  control.className = 'msg-copy-control';
  const button = createUiButton({ variant: 'custom', className: 'msg-copy' });
  button.setAttribute('aria-label', t('chat.ui.8'));
  button.title = t('chat.ui.8');
  button.append(
    createIcon('copy', { size: 16, className: 'msg-copy-idle' }),
    createIcon('check', { size: 16, className: 'msg-copy-success' }),
    createIcon('x', { size: 16, className: 'msg-copy-error' }),
  );

  const status = document.createElement('span');
  status.className = 'msg-copy-feedback';
  status.setAttribute('role', 'status');
  control.append(button, status);

  enableCopy(button, getText, result => {
    status.textContent = result === null ? '' : result === 'success' ? t('chat.ui.9') : t('chat.ui.10');
    button.title = status.textContent || t('chat.ui.8');
    button.dataset.result = result ?? '';
  });
  return control;
}

/**
 * Compact message timestamp: a short clock time with a full relative/date tooltip.
 */
function createMessageTime(timestamp: number | undefined): HTMLTimeElement {
  const time = document.createElement('time');
  time.className = 'msg-time';
  if (typeof timestamp !== 'number' || !Number.isFinite(timestamp) || timestamp <= 0) {
    time.hidden = true;
    return time;
  }
  const date = new Date(timestamp);
  const clock = date.toLocaleTimeString(getLocale(), { hour: '2-digit', minute: '2-digit' });
  const day = date.toLocaleDateString(getLocale(), { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
  time.setAttribute('datetime', date.toISOString());
  time.textContent = clock;
  time.title = `${formatRelativeTime(timestamp)} · ${day}, ${clock}`;
  return time;
}

/**
 * Format token usage including cache write/read and thinking breakdown when present.
 */
function formatUsage(usage: TurnUsage | null | undefined): string {
  if (!usage) return '';
  const { totalIn: inTok, output: outTok, cacheWrite, cacheRead, fresh, thinking } = turnBreakdown(usage);
  if (inTok <= 0 && outTok <= 0) return '';
  const fmt = (n: number): string => n.toLocaleString(getLocale());
  let inPart = t('remaining.dynamic.0', { count: fmt(inTok) });
  const writeTokens = cacheWrite ?? 0;
  const readTokens = cacheRead ?? 0;
  if (writeTokens > 0 || readTokens > 0) {
    const details: string[] = fresh === null ? [] : [t('remaining.dynamic.1', { count: fmt(fresh) })];
    if (writeTokens > 0) details.push(t('remaining.dynamic.2', { count: fmt(writeTokens) }));
    if (readTokens > 0) {
      const hitRate = inTok > 0 ? ` (${Math.round((readTokens / inTok) * 100)}%)` : '';
      details.push(`${t('remaining.dynamic.3', { count: fmt(readTokens) })}${hitRate}`);
    }
    inPart = `${inPart} (${details.join(' · ')})`;
  }
  const outPart = thinking > 0
    ? t('remaining.dynamic.4', { output: fmt(outTok), thinking: fmt(thinking) })
    : t('remaining.dynamic.5', { count: fmt(outTok) });
  return `${usage.usageScope === 'session' ? t('usage.session_label') : 'Token'}: ${inPart} · ${outPart}`;
}

/**
 * Create a DOM record for a single message.
 */
/** Narrow a DOM dataset value to a known agent id; anything else is treated as no agent. */
function agentIdOf(value: string | undefined): AgentId | undefined {
  return AGENT_IDS.find(id => id === value);
}

export function createMessageNode(msg: ChatMessage, handlers: MessageNodeHandlers): MessageNodeRecord {
  if (msg.role === 'user') {
    const row = document.createElement('div');
    row.className = 'msg-row msg-row-user';
    const bubble = document.createElement('div');
    bubble.className = 'msg-bubble-user';
    const { text: plainText, paths: uploaded } = splitUploadedImages(msg.text || '');
    if (uploaded.length) {
      const uploads = createImageStrip(handlers);
      uploads.update(uploaded);
      bubble.append(uploads.el);
    }
    if (plainText) {
      const text = document.createElement('div');
      text.className = 'msg-user-text msg-user-md';
      renderUserText(text, plainText);
      bubble.append(text);
    }
    row.append(bubble);
    // Time and actions sit under the bubble so the message itself stays uncluttered.
    const time = createMessageTime(msg.createdAt);
    const copy = plainText ? createMessageCopy(() => plainText) : null;
    let edit: HTMLButtonElement | null = null;
    if (plainText && typeof handlers.onEditMessage === 'function') {
      edit = createUiButton({ variant: 'custom', ownerDocument: document });
      edit.type = 'button';
      edit.className = 'msg-copy msg-edit';
      edit.setAttribute('aria-label', t('chat.ui.11'));
      edit.title = t('chat.ui.12');
      edit.append(createIcon('pencil', { size: 15 }));
      edit.addEventListener('click', () => handlers.onEditMessage?.(plainText, msg.id));
    }
    if (copy || edit || !time.hidden) {
      const meta = document.createElement('div');
      meta.className = 'msg-user-meta';
      if (!time.hidden) meta.append(time);
      if (edit) meta.append(edit);
      if (copy) meta.append(copy);
      row.append(meta);
    }
    return { el: row, update: () => {} };
  }

  if (msg.role === 'divider') {
    const divider = document.createElement('div');
    divider.className = 'msg-divider';
    const details = document.createElement('details');
    details.className = 'msg-divider-details';
    const pill = document.createElement('summary');
    pill.className = 'msg-divider-pill';
    if (msg.kind === 'compact') {
      pill.textContent = t('chat.ui.13');
      pill.title = t('chat.ui.compact_manual_hint');
    } else {
      const targetName = getAgentLabel(msg.toAgent || '');
      const modelPart = msg.toModel ? ` · ${msg.toModel}` : '';
      pill.textContent = t('extra.dynamic.5', { target: targetName, model: modelPart });
    }
    const body = document.createElement('pre');
    body.className = 'msg-divider-summary';
    details.append(pill, body);
    divider.appendChild(details);
    // Summary text only arrives after the handoff is built; reveal the toggle then.
    const apply = (next: ChatMessage): void => {
      body.textContent = next.summary || '';
      details.classList.toggle('has-summary', Boolean(next.summary));
      if (!next.summary) details.open = false;
    };
    apply(msg);
    return { el: divider, update: apply };
  }

  // Assistant message
  const article = document.createElement('article');
  article.className = 'msg-row msg-row-assistant';

  const header = document.createElement('div');
  header.className = 'msg-header';
  const metadata = document.createElement('div');
  metadata.className = 'msg-metadata';

  const identity = document.createElement('span');
  identity.className = 'msg-agent-identity';
  const label = document.createElement('strong');
  label.className = 'msg-agent-label';
  const model = document.createElement('span');
  model.className = 'msg-agent-model';
  let identityAgent: string | null = null;
  identity.append(label, model);

  const activity = document.createElement('span');
  activity.className = 'msg-activity';

  const workLabel = document.createElement('span');
  workLabel.className = 'msg-work-time';
  workLabel.hidden = true;

  const statusBadge = document.createElement('span');
  statusBadge.className = 'msg-status-badge';
  statusBadge.setAttribute('role', 'status');
  statusBadge.hidden = true;
  const statusLabel = document.createElement('span');
  const statusLoader = document.createElement('span');
  statusLoader.className = 'msg-status-loader';
  statusLoader.setAttribute('aria-hidden', 'true');
  for (let index = 0; index < 3; index += 1) {
    statusLoader.append(document.createElement('span'));
  }
  statusBadge.append(statusLabel, statusLoader);

  let copyText = '';
  const copy = createMessageCopy(() => copyText);
  const time = createMessageTime(msg.createdAt ?? msg.startedAt);
  const headerSide = document.createElement('div');
  headerSide.className = 'msg-header-side';
  if (!time.hidden) headerSide.append(time);
  headerSide.append(copy);
  activity.append(statusBadge, workLabel);
  metadata.append(identity, activity);
  header.append(metadata, headerSide);

  const onOpenArtifact = handlers.onOpenArtifact && ((path: string) => handlers.onOpenArtifact?.(path, msg.id));
  const timeline = createMessageTimeline({ ...handlers, onOpenArtifact,
    artifactForStep: step => msg.managedArtifacts && !step.output ? '' : handlers.artifactForStep?.(step),
  }, { startedAt: msg.startedAt ?? msg.createdAt });

  const notesEl = document.createElement('p');
  notesEl.className = 'msg-notes';
  notesEl.hidden = true;

  // Limit warning box
  const limitBox = document.createElement('div');
  limitBox.className = 'msg-limit-box';
  limitBox.hidden = true;

  // Stalled / idle CLI notice (non-destructive: user decides to keep waiting or stop)
  const stalledBox = document.createElement('div');
  stalledBox.className = 'msg-error-box msg-stalled-box';
  stalledBox.dataset.state = 'stalled';
  stalledBox.setAttribute('role', 'status');
  stalledBox.hidden = true;

  const stalledBody = document.createElement('div');
  stalledBody.className = 'msg-error-body';
  const stalledLabel = document.createElement('strong');
  stalledLabel.className = 'msg-error-label';
  const stalledText = document.createElement('p');
  stalledText.className = 'msg-error-text';
  stalledBody.append(stalledLabel, stalledText);

  const stalledActions = document.createElement('div');
  stalledActions.className = 'msg-error-actions';
  const keepWaitingBtn = createUiButton({ variant: 'custom', className: 'btn-retry msg-action-primary' });
  keepWaitingBtn.textContent = t('turn_error.stalled.wait');
  keepWaitingBtn.addEventListener('click', () => handlers.onKeepWaiting?.(msg.id));
  const stopStalledBtn = createUiButton({ variant: 'custom', className: 'btn-retry msg-action-ghost' });
  stopStalledBtn.textContent = t('turn_error.stalled.stop');
  stopStalledBtn.addEventListener('click', () => handlers.onStopStalled?.(msg.id));
  stalledActions.append(keepWaitingBtn, stopStalledBtn);
  stalledBox.append(stalledBody, stalledActions);

  // Error box + retry button
  const errorBox = document.createElement('div');
  errorBox.className = 'msg-error-box';
  errorBox.hidden = true;

  const errorText = document.createElement('p');
  errorText.className = 'msg-error-text';

  // Bold status label first: what happened, before the explanation and the actions.
  const errorLabel = document.createElement('strong');
  errorLabel.className = 'msg-error-label';

  const errorCode = document.createElement('span');
  errorCode.className = 'msg-error-code';
  errorCode.hidden = true;

  const errorCommandRow = document.createElement('div');
  errorCommandRow.className = 'msg-error-command';
  errorCommandRow.hidden = true;
  const errorCommand = document.createElement('code');
  errorCommand.className = 'msg-error-command-code';
  let loginCommandText = '';
  const copyCommandBtn = createUiButton({ variant: 'custom', className: 'btn-retry msg-action-ghost' });
  copyCommandBtn.textContent = t('turn_error.cli_auth.copy');
  copyCommandBtn.hidden = true;
  enableCopy(copyCommandBtn, () => loginCommandText, result => {
    copyCommandBtn.textContent = result === 'success' ? t('turn_error.cli_auth.copied') : t('turn_error.cli_auth.copy');
  });
  errorCommandRow.append(errorCommand, copyCommandBtn);

  const errorBody = document.createElement('div');
  errorBody.className = 'msg-error-body';
  errorBody.append(errorLabel, errorCode, errorText, errorCommandRow);

  const errorActions = document.createElement('div');
  errorActions.className = 'msg-error-actions';

  // One action hierarchy per callout: one solid primary, the rest quiet ghosts.
  const retryBtn = createUiButton({ variant: 'custom', className: 'btn-retry msg-action-primary msg-error-retry' });
  retryBtn.textContent = t('chat.ui.14');
  retryBtn.addEventListener('click', () => handlers.onRetry(msg.id));

  // The CLI no longer has the session: retrying would resume the same stale id, so offer a new one.
  const recoverBtn = createUiButton({ variant: 'custom', className: 'btn-retry msg-action-ghost' });
  recoverBtn.hidden = true;
  recoverBtn.textContent = t('chat.ui.15');
  recoverBtn.addEventListener('click', () => handlers.onRecoverSession?.(msg.id));

  const chooseFolderBtn = createUiButton({ variant: 'custom', className: 'btn-retry msg-action-primary' });
  chooseFolderBtn.hidden = true;
  chooseFolderBtn.textContent = t('turn_error.cwd_missing.choose_folder');
  chooseFolderBtn.addEventListener('click', () => handlers.onChooseFolder?.(msg.id));

  // Run in background: retry as a background subtask (non-blocking)
  const backgroundBtn = createUiButton({ variant: 'custom', className: 'btn-retry btn-background msg-action-ghost' });
  backgroundBtn.hidden = true;
  backgroundBtn.setAttribute('aria-label', t('chat.ui.16'));
  backgroundBtn.title = t('chat.ui.17');
  const backgroundLabel = document.createElement('span');
  backgroundLabel.textContent = t('chat.ui.18');
  backgroundBtn.append(createIcon('cpu', { size: 14 }), backgroundLabel);
  backgroundBtn.addEventListener('click', () => handlers.onRunInBackground?.(msg.id));

  errorActions.append(chooseFolderBtn, retryBtn, recoverBtn, backgroundBtn);
  errorBox.append(errorBody, errorActions);

  // Usage footer
  const usageEl = document.createElement('div');
  usageEl.className = 'msg-usage';
  usageEl.hidden = true;

  const limitText = document.createElement('span');
  const limitBtn = createUiButton({ variant: 'custom', className: 'btn-retry msg-limit-continue' });
  limitBtn.hidden = true;
  limitBtn.addEventListener('click', () => handlers.onContinueWith?.(agentIdOf(limitBtn.dataset.agent), msg.id));
  limitBox.append(limitText, limitBtn);

  const imageStrip = createImageStrip(handlers);
  const { onOpenTurnChanges } = handlers;
  const turnChanges = createTurnChanges({
    ...handlers,
    onOpenChanges: onOpenTurnChanges ? path => onOpenTurnChanges(path, msg.id) : handlers.onOpenChanges,
  });
  const appViews = createChatViews(handlers);
  const questionCard = createQuestionCard(handlers, () => msg.id);
  // Pending questions are answered in the dock above the composer; the transcript keeps a marker.
  const questionNote = document.createElement('p');
  questionNote.className = 'msg-question-note';
  questionNote.hidden = true;
  const questionNoteLabel = document.createElement('span');
  questionNoteLabel.className = 'msg-question-note-label';
  questionNoteLabel.textContent = t('chat.ui.19');
  const questionNoteText = document.createElement('span');
  questionNoteText.className = 'msg-question-note-text';
  questionNote.append(questionNoteLabel, questionNoteText);
  const blockedCard = createBlockedCard(handlers, () => msg.id);
  const memoryCard = createMemoryActionCard(handlers, () => msg.id);
  // MCP offered after a finished answer: a quiet button under it instead of a card over the composer.
  const mcpOffer = createUiButton({ variant: 'secondary', className: 'btn-secondary msg-mcp-offer' });
  mcpOffer.hidden = true;
  mcpOffer.textContent = t('composer.mcp.offer');
  mcpOffer.title = t('composer.mcp.detail_auto');
  mcpOffer.addEventListener('click', () => handlers.onRecoverMcp?.(msg.id));
  const deliveries = createAnswerFiles({ onOpenArtifact, canOpenArtifact: handlers.canOpenArtifact, displayPath: handlers.displayPath });
  deliveries.el.hidden = true;
  const proposal = skillCard();
  article.append(header, timeline.el, appViews.el, proposal.node, imageStrip.el, deliveries.el, turnChanges.el, questionCard.el, questionNote, blockedCard.el, memoryCard.el, mcpOffer,
    notesEl, limitBox, errorBox, stalledBox, usageEl);

  let lastSnap: MessageSnapshot | null = null;

  function update(nextMsg: ChatMessage): void {
    msg = nextMsg;
    if (handlers.retryState) {
      const state = handlers.retryState(nextMsg);
      retryBtn.hidden = state === 'hidden';
      retryBtn.disabled = state === 'disabled';
    }
    memoryCard.update(nextMsg.memoryAction, nextMsg.appActionError);
    // Active pending questions live in the above-composer turn dock; the transcript keeps a marker
    // and only answered/dismissed summaries render as a card.
    const pendingQuestion = nextMsg.question?.status === 'pending' ? nextMsg.question : null;
    const questionKey = nextMsg.question
      ? JSON.stringify([nextMsg.question.id, nextMsg.question.status, nextMsg.question.answer, nextMsg.question.prompt]) : '';
    questionCard.update(pendingQuestion ? null : (nextMsg.question ?? null));
    questionNote.hidden = !pendingQuestion;
    if (pendingQuestion) questionNoteText.textContent = pendingQuestion.prompt;
    blockedCard.update(nextMsg.blocked?.state === 'blocked' ? { ...nextMsg, blocked: null } : nextMsg);
    const steps = nextMsg.steps || [];
    const notesLen = nextMsg.notes?.length ?? 0;
    const limit = nextMsg.limit;
    // The card reads the shared quota store, so it stays in sync with the sidebar and model picker.
    const liveQuota = limit ? handlers.describeQuota?.(nextMsg.agent, nextMsg.model) ?? '' : '';
    const limitKey = limit ? `${limit.status ?? ''}|${limit.utilization ?? ''}|${limit.resetsAt ?? ''}|${liveQuota}` : '';
    const prev = lastSnap;
    if (
      prev &&
      nextMsg.status !== 'streaming' &&
      prev.status === nextMsg.status &&
      prev.text === nextMsg.text &&
      prev.answerOffset === nextMsg.answerOffset &&
      prev.appActionError === nextMsg.appActionError &&
      prev.blocked === nextMsg.blocked &&
      prev.mcpIssue === nextMsg.mcpIssue &&
      prev.networkIssue === nextMsg.networkIssue &&
      prev.appActionStart === nextMsg.appActionStart &&
      prev.steps.length === steps.length &&
      steps.every((item, index) => item === prev.steps[index]) &&
      prev.durationMs === nextMsg.durationMs &&
      prev.error === nextMsg.error &&
      prev.usage === nextMsg.usage &&
      prev.limitKey === limitKey &&
      prev.notesLen === notesLen &&
      prev.agent === nextMsg.agent &&
      prev.model === nextMsg.model &&
      prev.effort === nextMsg.effort &&
      prev.questionKey === questionKey &&
      prev.retryContext === nextMsg.retryContext &&
      prev.stalled === nextMsg.stalled
    ) {
      return;
    }
    lastSnap = {
      status: nextMsg.status,
      text: nextMsg.text,
      answerOffset: nextMsg.answerOffset,
      appActionError: nextMsg.appActionError,
      blocked: nextMsg.blocked,
      mcpIssue: nextMsg.mcpIssue,
      networkIssue: nextMsg.networkIssue,
      appActionStart: nextMsg.appActionStart,
      steps: [...steps],
      durationMs: nextMsg.durationMs,
      error: nextMsg.error,
      usage: nextMsg.usage,
      limitKey,
      notesLen,
      agent: nextMsg.agent,
      model: nextMsg.model,
      effort: nextMsg.effort,
      questionKey,
      retryContext: nextMsg.retryContext,
      stalled: nextMsg.stalled,
    };
    const agentName = getAgentLabel(nextMsg.agent || '');
    const modelLabel = `${nextMsg.model || t('remaining.chat.default_model')} · ${nextMsg.effort || t('remaining.chat.default')}`;
    // The identity row matches the agent icons used by the composer and quota views.
    if (identityAgent !== (nextMsg.agent || '')) {
      identityAgent = nextMsg.agent || '';
      identity.replaceChildren(createAgentIcon(identityAgent || 'claude', 14), label, model);
    }
    if (label.textContent !== agentName) label.textContent = agentName;
    if (model.textContent !== modelLabel) {
      model.textContent = modelLabel;
      model.title = modelLabel;
    }

    const isStreaming = nextMsg.status === 'streaming';

    copyText = nextMsg.text || '';
    const appActionStart = nextMsg.appActionStart ?? (nextMsg.managedArtifacts && nextMsg.status === 'streaming'
      ? readChatAction(copyText, true)?.start : undefined);
    if (typeof appActionStart === 'number' && Number.isSafeInteger(appActionStart)) copyText = copyText.slice(0, appActionStart);
    const visibleText = proposal.update(isStreaming ? '' : copyText);
    copy.hidden = !copyText;

    const blockedNow = nextMsg.blocked?.state === 'blocked' && !isStreaming;
    const status: StatusKey | '' = blockedNow ? 'blocked' : isStatusKey(nextMsg.status) ? nextMsg.status : '';
    const statusText = (isStreaming && nextMsg.activity ? activityLabels[nextMsg.activity] : '')
      || (status ? statusLabels[status] : '')
      || '';
    if (statusLabel.textContent !== statusText) statusLabel.textContent = statusText;
    // While waiting on the CLI, keep the phase label visible; active turns collapse to dots.
    const badgeActivity = isStreaming
      ? (nextMsg.activity === 'preparing' || nextMsg.activity === 'waiting' ? nextMsg.activity : 'working') : '';
    if (statusBadge.dataset.state !== status || (statusBadge.dataset.activity ?? '') !== badgeActivity) {
      statusBadge.dataset.state = status;
      statusBadge.dataset.activity = badgeActivity;
      statusBadge.hidden = !statusText;
      statusLabel.classList.toggle('sr-only', isStreaming && badgeActivity === 'working');
      statusLoader.hidden = !isStreaming;
    }

    workLabel.hidden = isStreaming || typeof nextMsg.durationMs !== 'number';
    if (!workLabel.hidden) workLabel.textContent = formatDuration(nextMsg.durationMs ?? 0);

    // A trailing permission block is hidden once the dock offers its choice: Plan turns, or a matching issue.
    const requestKind = planPermissionKind(copyText);
    const requestPending = requestKind !== null && Boolean({
      mcp: nextMsg.mcpIssue,
      network: nextMsg.networkIssue,
      auto: nextMsg.blocked,
    }[requestKind]);
    const permission: string = nextMsg.blocked?.permission ?? nextMsg.retryContext?.permission ?? '';
    const offered = ['read-only', 'read'].includes(permission) || requestPending;
    const permissionRange = offered ? planPermissionRange(copyText) : null;
    const paths: string[] = nextMsg.managedArtifacts && !isStreaming
      ? [...new Set(steps.filter(step => step.output && step.kind === 'file').map(step => step.detail))] : [];
    const showPath: (path: string) => string = handlers.displayPath ?? (path => path);
    const changed = changedFiles(steps);
    const changedKeys = new Set(changed.flatMap(file => [file.path, showPath(file.path)]));
    const deliveryPaths = paths.filter(path => !changedKeys.has(path) && !changedKeys.has(showPath(path)));
    timeline.update(permissionRange ? copyText.slice(0, permissionRange[0]) : isStreaming ? copyText : visibleText, nextMsg.steps || [],
      isStreaming, nextMsg.answerOffset, Boolean(nextMsg.question), nextMsg.managedArtifacts ? paths : null);
    deliveries.el.hidden = !deliveryPaths.length;
    if (deliveryPaths.length) deliveries.update(deliveryPaths.map(path => `Artefak: ${path}`).join('\n'));
    turnChanges.update(nextMsg.steps || [], nextMsg.status);
    appViews.update(nextMsg.steps || []);
    imageStrip.update(imagePathsFromSteps(nextMsg.managedArtifacts ? steps.filter(step => step.output) : steps));

    const notes = nextMsg.notes?.join('\n') ?? '';
    notesEl.hidden = !notes;
    if (notesEl.textContent !== notes) notesEl.textContent = notes;

    // Limit
    if (limit && ((limit.status && limit.status !== 'allowed') || (limit.utilization ?? 0) >= 0.8)) {
      limitBox.hidden = false;
      const resetInfo = limit.resetsAt
        ? t('chat.quota_reset', { time: new Date(limit.resetsAt).toLocaleTimeString(getLocale(), { hour: '2-digit', minute: '2-digit' }) })
        : '';
      const blocked = isLimitBlocking(limit);
      const suggestion = blocked ? handlers.suggestAgent?.(nextMsg.agent) : null;
      const head = blocked ? t('remaining.dynamic.6', { agent: agentName }) : t('remaining.dynamic.7', { agent: agentName });
      limitText.textContent = liveQuota
        ? `${head} ${t('chat.quota_current', { status: liveQuota })}${blocked && !suggestion ? t('remaining.chat.switch') : ''} `
        : blocked
          ? `${head}${resetInfo}${suggestion ? '' : t('remaining.chat.switch')} `
          : `${head}${resetInfo} `;
      limitBtn.hidden = !suggestion;
      if (suggestion) {
        limitBtn.dataset.agent = suggestion;
        limitBtn.textContent = t('remaining.dynamic.8', { agent: getAgentLabel(suggestion) });
      }
    } else {
      limitBox.hidden = true;
    }

    // Stalled / no response yet notice while streaming
    const showStalled = isStreaming && nextMsg.stalled === true;
    stalledBox.hidden = !showStalled;
    if (showStalled) {
      stalledLabel.textContent = t('turn_error.stalled.title');
      stalledText.textContent = t('turn_error.stalled.body', { agent: agentName });
    }

    // Error (a permission block explains itself in its own card)
    const code = nextMsg.error?.code === undefined || nextMsg.error?.code === null ? '' : String(nextMsg.error.code);
    const sessionGone = code === MISSING_SESSION_CODE;
    const cliMissing = code === CLI_MISSING_CODE;
    const cliAuth = code === CLI_AUTH_CODE;
    const cliBroken = code === CLI_BROKEN_CODE;
    const cwdMissing = code === CWD_MISSING_CODE;
    const emptyResult = code === EMPTY_RESULT_CODE;
    const networkFailure = Boolean(nextMsg.error && !sessionGone && !cliMissing && !cliAuth && !cliBroken && !cwdMissing && !emptyResult
      && (nextMsg.networkIssue || hasTurnConnectionFailure(nextMsg)));
    const superseded = nextMsg.status === 'superseded';
    if (!handlers.retryState) retryBtn.hidden = !nextMsg.retryContext || sessionGone || superseded;
    retryBtn.textContent = nextMsg.status === 'interrupted' ? t('chat.ui.20') : t('chat.ui.14');
    recoverBtn.hidden = !sessionGone || !nextMsg.retryContext;
    chooseFolderBtn.hidden = !cwdMissing || superseded || !handlers.onChooseFolder;
    // Show background button for failed/interrupted messages that can be retried (not session gone)
    backgroundBtn.hidden = !nextMsg.retryContext || sessionGone || cwdMissing || superseded;
    if (nextMsg.error && !blockedNow) {
      errorBox.hidden = false;
      errorBox.dataset.state = sessionGone ? 'session-lost'
        : nextMsg.status === 'interrupted' ? 'interrupted' : 'failed';
      errorCode.hidden = sessionGone || !code;
      errorCode.textContent = sessionGone ? '' : code;
      loginCommandText = cliAuth ? loginCommandFor(nextMsg.agent ?? 'claude') : '';
      errorCommandRow.hidden = !cliAuth;
      copyCommandBtn.hidden = !cliAuth;
      if (cliAuth) errorCommand.textContent = loginCommandText;

      if (sessionGone) {
        errorLabel.textContent = t('chat.error.session_lost');
        errorText.textContent = t('chat.session_missing', { agent: agentName });
      } else if (cliMissing) {
        errorLabel.textContent = t('turn_error.cli_missing.title');
        errorText.textContent = t('turn_error.cli_missing.body', { agent: agentName });
      } else if (cliAuth) {
        errorLabel.textContent = t('turn_error.cli_auth.title');
        errorText.textContent = t('turn_error.cli_auth.body', { agent: agentName });
      } else if (cliBroken) {
        errorLabel.textContent = t('turn_error.cli_broken.title');
        const body = t('turn_error.cli_broken.body', { agent: agentName });
        errorText.textContent = nextMsg.error.message ? `${body} (${nextMsg.error.message})` : body;
      } else if (cwdMissing) {
        errorLabel.textContent = t('turn_error.cwd_missing.title');
        const cwd = nextMsg.retryContext?.cwd || '';
        errorText.textContent = cwd
          ? t('turn_error.cwd_missing.body', { cwd })
          : (nextMsg.error.message || t('turn_error.cwd_missing.body', { cwd: '' }));
      } else if (emptyResult) {
        errorLabel.textContent = t('turn_error.empty.title');
        errorText.textContent = nextMsg.error.message || t('turn_error.empty.body', { agent: agentName });
      } else if (networkFailure) {
        errorLabel.textContent = t('turn_error.network.title');
        const body = t('turn_error.network.body');
        errorText.textContent = nextMsg.error.message ? `${body} (${nextMsg.error.message})` : body;
      } else {
        errorLabel.textContent = t(nextMsg.status === 'interrupted' ? 'chat.error.interrupted' : 'chat.error.failed');
        errorText.textContent = nextMsg.error.message || '';
      }
    } else {
      errorCode.hidden = true;
      errorCode.textContent = '';
      errorCommandRow.hidden = true;
      loginCommandText = '';
      errorBox.hidden = true;
    }

    mcpOffer.hidden = isStreaming || superseded || !(nextMsg.mcpIssue?.auto && nextMsg.mcpIssue.canRetry);

    // Usage
    const usageText = nextMsg.status !== 'streaming' ? formatUsage(nextMsg.usage) : '';
    if (usageText) {
      usageEl.textContent = usageText;
      usageEl.hidden = false;
    } else {
      usageEl.hidden = true;
    }
  }

  update(msg);
  return { el: article, update, revealWork: timeline.revealWork, cleanup: () => { timeline.cleanup(); appViews.close(); } };
}
