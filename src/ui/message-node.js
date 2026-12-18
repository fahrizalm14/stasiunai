import { createMessageTimeline } from './message-timeline.js';
import { planPermissionRange } from '../core/permission-block.js';
import { createTurnChanges } from './turn-changes.js';
import { enableCopy } from './clipboard.js';
import { getAgentLabel } from './agents.js';
import { MISSING_SESSION_CODE } from '../core/agents/missing-session.js';
import { createAgentIcon, createIcon } from './icons.js';
import { isLimitBlocking } from '../core/limit-switch.js';
import { createImageStrip, imagePathsFromSteps, splitUploadedImages } from './message-images.js';
import { createBlockedCard, createQuestionCard } from './turn-cards.js';
import { turnBreakdown } from './context-meter.js';
import { renderUserText } from './user-text.js';

const statusLabels = {
  streaming: 'Menjalankan',
  done: 'Selesai',
  stopped: 'Dihentikan',
  error: 'Gagal',
  interrupted: 'Terputus',
  blocked: 'Terblokir oleh izin',
};

const activityLabels = {
  preparing: 'Menyiapkan permintaan',
  waiting: 'Menunggu respons agen',
  working: statusLabels.streaming,
};

function createMessageCopy(getText) {
  const control = document.createElement('span');
  control.className = 'msg-copy-control';
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'msg-copy';
  button.setAttribute('aria-label', 'Salin pesan');
  button.title = 'Salin pesan';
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
    status.textContent = result === null ? '' : result === 'success' ? 'Pesan tersalin' : 'Gagal menyalin pesan';
    button.title = status.textContent || 'Salin pesan';
    button.dataset.result = result ?? '';
  });
  return control;
}

/**
 * Format elapsed time in whole seconds, with minutes for longer turns.
 * @param {number} ms
 * @returns {string}
 */
function formatWorkDuration(ms) {
  const seconds = Math.max(1, Math.floor(ms / 1000));
  const minutes = Math.floor(seconds / 60);
  const remainder = seconds % 60;
  if (!minutes) return `${seconds} dtk`;
  return remainder ? `${minutes} mnt ${remainder} dtk` : `${minutes} mnt`;
}

/**
 * Format token usage including cache write/read and thinking breakdown when present.
 * @param {any} usage
 * @returns {string}
 */
function formatUsage(usage) {
  if (!usage) return '';
  const { totalIn: inTok, output: outTok, cacheWrite, cacheRead, fresh, thinking } = turnBreakdown(usage);
  if (inTok <= 0 && outTok <= 0) return '';
  const fmt = n => n.toLocaleString('id-ID');
  let inPart = `${fmt(inTok)} masuk`;
  if (cacheWrite > 0 || cacheRead > 0) {
    const details = fresh === null ? [] : [`${fmt(fresh)} baru`];
    if (cacheWrite > 0) details.push(`${fmt(cacheWrite)} tulis cache`);
    if (cacheRead > 0) details.push(`${fmt(cacheRead)} baca cache`);
    inPart = `${inPart} (${details.join(' · ')})`;
  }
  const outPart = thinking > 0
    ? `${fmt(outTok)} keluar (${fmt(thinking)} penalaran)`
    : `${fmt(outTok)} keluar`;
  return `Token: ${inPart} · ${outPart}`;
}

/**
 * Create a DOM record for a single message.
 * @param {import('./state.js').ChatMessage} msg
 * @param {{ onRetry: (messageId: string) => void, onRecoverSession?: (messageId: string) => void }} handlers
 */
export function createMessageNode(msg, handlers) {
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
    if (plainText) row.append(createMessageCopy(() => plainText));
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
      pill.textContent = 'Konteks dipadatkan';
    } else {
      const targetName = getAgentLabel(msg.toAgent || '');
      const modelPart = msg.toModel ? ` · ${msg.toModel}` : '';
      pill.textContent = `Pindah ke ${targetName}${modelPart}`;
    }
    const body = document.createElement('pre');
    body.className = 'msg-divider-summary';
    details.append(pill, body);
    divider.appendChild(details);
    // Summary text only arrives after the handoff is built; reveal the toggle then.
    const apply = next => {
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
  let identityAgent = null;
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
  activity.append(statusBadge, workLabel);
  metadata.append(identity, activity);
  header.append(metadata, copy);

  const timeline = createMessageTimeline(handlers);

  const notesEl = document.createElement('p');
  notesEl.className = 'msg-notes';
  notesEl.hidden = true;

  // Limit warning box
  const limitBox = document.createElement('div');
  limitBox.className = 'msg-limit-box';
  limitBox.hidden = true;

  // Error box + retry button
  const errorBox = document.createElement('div');
  errorBox.className = 'msg-error-box';
  errorBox.hidden = true;

  const errorText = document.createElement('p');
  errorText.className = 'msg-error-text';

  // One action hierarchy per callout: one solid primary, the rest quiet ghosts.
  const retryBtn = document.createElement('button');
  retryBtn.type = 'button';
  retryBtn.className = 'btn-retry msg-action-primary';
  retryBtn.textContent = 'Coba lagi';
  retryBtn.addEventListener('click', () => handlers.onRetry(msg.id));

  // The CLI no longer has the session: retrying would resume the same stale id, so offer a new one.
  const recoverBtn = document.createElement('button');
  recoverBtn.type = 'button';
  recoverBtn.className = 'btn-retry msg-action-ghost';
  recoverBtn.hidden = true;
  recoverBtn.textContent = 'Mulai sesi baru dari ringkasan';
  recoverBtn.addEventListener('click', () => handlers.onRecoverSession?.(msg.id));

  // Run in background: retry as a background subtask (non-blocking)
  const backgroundBtn = document.createElement('button');
  backgroundBtn.type = 'button';
  backgroundBtn.className = 'btn-retry btn-background msg-action-ghost';
  backgroundBtn.hidden = true;
  backgroundBtn.setAttribute('aria-label', 'Jalankan ulang di latar belakang');
  backgroundBtn.title = 'Jalankan ulang di latar belakang tanpa menunggu di chat';
  const backgroundLabel = document.createElement('span');
  backgroundLabel.textContent = 'Latar belakang';
  backgroundBtn.append(createIcon('cpu', { size: 14 }), backgroundLabel);
  backgroundBtn.addEventListener('click', () => handlers.onRunInBackground?.(msg.id));

  errorBox.append(errorText, retryBtn, recoverBtn, backgroundBtn);

  // Usage footer
  const usageEl = document.createElement('div');
  usageEl.className = 'msg-usage';
  usageEl.hidden = true;

  const limitText = document.createElement('span');
  const limitBtn = document.createElement('button');
  limitBtn.type = 'button';
  limitBtn.className = 'btn-retry msg-limit-continue';
  limitBtn.hidden = true;
  limitBtn.addEventListener('click', () => handlers.onContinueWith?.(limitBtn.dataset.agent, msg.id));
  limitBox.append(limitText, limitBtn);

  const imageStrip = createImageStrip(handlers);
  const turnChanges = createTurnChanges(handlers);
  const questionCard = createQuestionCard(handlers, () => msg.id);
  // Pending questions are answered in the dock above the composer; the transcript keeps a marker.
  const questionNote = document.createElement('p');
  questionNote.className = 'msg-question-note';
  questionNote.hidden = true;
  const questionNoteLabel = document.createElement('span');
  questionNoteLabel.className = 'msg-question-note-label';
  questionNoteLabel.textContent = 'Butuh jawaban';
  const questionNoteText = document.createElement('span');
  questionNoteText.className = 'msg-question-note-text';
  questionNote.append(questionNoteLabel, questionNoteText);
  const blockedCard = createBlockedCard(handlers, () => msg.id);
  article.append(header, timeline.el, imageStrip.el, turnChanges.el, questionCard.el, questionNote, blockedCard.el,
    notesEl, limitBox, errorBox, usageEl);

  let lastSnap = null;

  /** @param {import('./state.js').ChatMessage} nextMsg */
  function update(nextMsg) {
    msg = nextMsg;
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
    if (
      lastSnap &&
      nextMsg.status !== 'streaming' &&
      lastSnap.status === nextMsg.status &&
      lastSnap.text === nextMsg.text &&
      lastSnap.answerOffset === nextMsg.answerOffset &&
      lastSnap.steps.length === steps.length &&
      steps.every((item, index) => item === lastSnap.steps[index]) &&
      lastSnap.durationMs === nextMsg.durationMs &&
      lastSnap.error === nextMsg.error &&
      lastSnap.usage === nextMsg.usage &&
      lastSnap.limitKey === limitKey &&
      lastSnap.notesLen === notesLen &&
      lastSnap.agent === nextMsg.agent &&
      lastSnap.model === nextMsg.model &&
      lastSnap.effort === nextMsg.effort &&
      lastSnap.questionKey === questionKey &&
      lastSnap.retryContext === nextMsg.retryContext
    ) {
      return;
    }
    lastSnap = {
      status: nextMsg.status,
      text: nextMsg.text,
      answerOffset: nextMsg.answerOffset,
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
    };
    const agentName = getAgentLabel(nextMsg.agent || '');
    const modelLabel = `${nextMsg.model || 'Model bawaan CLI'} · ${nextMsg.effort || 'bawaan'}`;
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
    copy.hidden = !copyText;

    const blockedNow = nextMsg.blocked?.state === 'blocked' && !isStreaming;
    const status = blockedNow ? 'blocked' : Object.hasOwn(statusLabels, nextMsg.status) ? nextMsg.status : '';
    const statusText = (isStreaming && activityLabels[nextMsg.activity]) || statusLabels[status] || '';
    if (statusLabel.textContent !== statusText) statusLabel.textContent = statusText;
    if (statusBadge.dataset.state !== status) {
      statusBadge.dataset.state = status;
      statusBadge.hidden = !statusText;
      statusLabel.classList.toggle('sr-only', isStreaming);
      statusLoader.hidden = !isStreaming;
    }

    workLabel.hidden = isStreaming || typeof nextMsg.durationMs !== 'number';
    if (!workLabel.hidden) workLabel.textContent = formatWorkDuration(nextMsg.durationMs);

    const permissionRange = ['read-only', 'read'].includes(nextMsg.blocked?.permission)
      ? planPermissionRange(copyText) : null;
    timeline.update(permissionRange ? copyText.slice(0, permissionRange[0]) : copyText, nextMsg.steps || [],
      isStreaming, nextMsg.answerOffset, Boolean(nextMsg.question));
    turnChanges.update(nextMsg.steps || [], nextMsg.status);
    imageStrip.update(imagePathsFromSteps(nextMsg.steps));

    const notes = nextMsg.notes?.join('\n') ?? '';
    notesEl.hidden = !notes;
    if (notesEl.textContent !== notes) notesEl.textContent = notes;

    // Limit
    if (limit && ((limit.status && limit.status !== 'allowed') || limit.utilization >= 0.8)) {
      limitBox.hidden = false;
      const resetInfo = nextMsg.limit.resetsAt
        ? ` Reset sekitar ${new Date(nextMsg.limit.resetsAt).toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit' })}.`
        : '';
      const blocked = isLimitBlocking(limit);
      const suggestion = blocked ? handlers.suggestAgent?.(nextMsg.agent) : null;
      const head = blocked ? `Kuota ${agentName} habis saat giliran ini.` : `Kuota ${agentName} mendekati batas.`;
      limitText.textContent = liveQuota
        ? `${head} Status terkini: ${liveQuota}.${blocked && !suggestion ? ' Ganti agen di kotak pesan untuk melanjutkan.' : ''} `
        : blocked
          ? `${head}${resetInfo}${suggestion ? '' : ' Ganti agen di kotak pesan untuk melanjutkan.'} `
          : `${head}${resetInfo} `;
      limitBtn.hidden = !suggestion;
      if (suggestion) {
        limitBtn.dataset.agent = suggestion;
        limitBtn.textContent = `Lanjutkan dengan ${getAgentLabel(suggestion)}`;
      }
    } else {
      limitBox.hidden = true;
    }

    // Error (a permission block explains itself in its own card)
    const sessionGone = nextMsg.error?.code === MISSING_SESSION_CODE;
    const superseded = nextMsg.status === 'superseded';
    retryBtn.hidden = !nextMsg.retryContext || sessionGone || superseded;
    retryBtn.textContent = nextMsg.status === 'interrupted' ? 'Jalankan ulang' : 'Coba lagi';
    recoverBtn.hidden = !sessionGone || !nextMsg.retryContext;
    // Show background button for failed/interrupted messages that can be retried (not session gone)
    backgroundBtn.hidden = !nextMsg.retryContext || sessionGone || superseded;
    if (nextMsg.error && !blockedNow) {
      errorBox.hidden = false;
      if (sessionGone) {
        errorText.textContent = `Sesi ${getAgentLabel(nextMsg.agent || '')} sudah tidak ada di CLI, jadi percobaan ulang `
          + 'tidak bisa melanjutkannya. Riwayat chat tetap tersimpan. Mulai sesi baru dari ringkasan untuk melanjutkan.';
      } else {
        const prefix = nextMsg.error.code ? `[${nextMsg.error.code}] ` : '';
        errorText.textContent = `${prefix}${nextMsg.error.message}`;
      }
    } else {
      errorBox.hidden = true;
    }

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
  return { el: article, update, cleanup() { timeline.cleanup(); } };
}

