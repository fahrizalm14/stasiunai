import { createMessageTimeline } from './message-timeline.js';
import { createTurnChanges } from './turn-changes.js';
import { enableCopy } from './clipboard.js';
import { getAgentLabel } from './agents.js';
import { createIcon } from './icons.js';
import { isLimitBlocking } from '../core/limit-switch.js';
import { createImageStrip, imagePathsFromSteps, splitUploadedImages } from './message-images.js';

const statusLabels = {
  streaming: 'Sedang bekerja',
  done: 'Selesai',
  stopped: 'Dihentikan',
  error: 'Gagal',
};

const workMinutes = new Intl.NumberFormat('id-ID', { maximumFractionDigits: 2 });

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
 * Format elapsed time in seconds up to 30 seconds and in minutes above that.
 * @param {number} ms
 * @returns {string}
 */
function formatWorkDuration(ms) {
  if (ms > 30_000) return `${workMinutes.format(ms / 60_000)} mnt`;
  const secs = Math.max(1, Math.round(ms / 1000));
  return `${secs} dtk`;
}

/**
 * Create a DOM record for a single message.
 * @param {import('./state.js').ChatMessage} msg
 * @param {{ onRetry: (messageId: string) => void }} handlers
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
      text.className = 'msg-user-text';
      text.textContent = plainText;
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
    const targetName = getAgentLabel(msg.toAgent || '');
    const modelPart = msg.toModel ? ` · ${msg.toModel}` : '';
    pill.textContent = `Pindah ke ${targetName}${modelPart}`;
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

  const label = document.createElement('span');
  label.className = 'msg-agent-label';

  const thinkingDots = document.createElement('span');
  thinkingDots.className = 'msg-thinking-dots';
  thinkingDots.setAttribute('aria-hidden', 'true');
  thinkingDots.hidden = true;
  for (let i = 0; i < 3; i += 1) {
    const dot = document.createElement('span');
    dot.className = 'thinking-dot';
    thinkingDots.appendChild(dot);
  }

  const workLabel = document.createElement('span');
  workLabel.className = 'msg-work-time';
  workLabel.hidden = true;

  const statusBadge = document.createElement('span');
  statusBadge.className = 'msg-status-badge';
  statusBadge.setAttribute('role', 'status');
  statusBadge.hidden = true;

  let copyText = '';
  const copy = createMessageCopy(() => copyText);
  const remember = document.createElement('button');
  remember.type = 'button';
  remember.className = 'msg-remember';
  remember.title = 'Ingat ini';
  remember.setAttribute('aria-label', 'Ingat ini');
  remember.append(createIcon('sparkle', { size: 16 }));
  remember.addEventListener('click', () => handlers.onRemember?.(copyText, msg.id));
  remember.hidden = !handlers.onRemember;
  header.append(label, statusBadge, thinkingDots, workLabel, remember, copy);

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

  const retryBtn = document.createElement('button');
  retryBtn.type = 'button';
  retryBtn.className = 'btn-retry';
  retryBtn.textContent = 'Coba lagi';
  retryBtn.addEventListener('click', () => handlers.onRetry(msg.id));

  errorBox.append(errorText, retryBtn);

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
  article.append(header, timeline.el, imageStrip.el, turnChanges.el, notesEl, limitBox, errorBox, usageEl);

  /** @type {ReturnType<typeof setInterval> | null} */
  let timerId = null;
  let lastSnap = null;

  function stopTimer() {
    if (timerId !== null) {
      clearInterval(timerId);
      timerId = null;
    }
  }

  /** @param {import('./state.js').ChatMessage} nextMsg */
  function update(nextMsg) {
    const steps = nextMsg.steps || [];
    const lastStep = steps.at(-1);
    const notesLen = nextMsg.notes?.length ?? 0;
    const limit = nextMsg.limit;
    const limitKey = limit ? `${limit.status ?? ''}|${limit.utilization ?? ''}|${limit.resetsAt ?? ''}` : '';
    if (
      lastSnap &&
      nextMsg.status !== 'streaming' &&
      lastSnap.status === nextMsg.status &&
      lastSnap.text === nextMsg.text &&
      lastSnap.stepsLen === steps.length &&
      lastSnap.lastStep === lastStep &&
      lastSnap.durationMs === nextMsg.durationMs &&
      lastSnap.error === nextMsg.error &&
      lastSnap.usage === nextMsg.usage &&
      lastSnap.limitKey === limitKey &&
      lastSnap.notesLen === notesLen &&
      lastSnap.agent === nextMsg.agent &&
      lastSnap.model === nextMsg.model &&
      lastSnap.effort === nextMsg.effort &&
      lastSnap.retryContext === nextMsg.retryContext
    ) {
      return;
    }
    lastSnap = {
      status: nextMsg.status,
      text: nextMsg.text,
      stepsLen: steps.length,
      lastStep,
      durationMs: nextMsg.durationMs,
      error: nextMsg.error,
      usage: nextMsg.usage,
      limitKey,
      notesLen,
      agent: nextMsg.agent,
      model: nextMsg.model,
      effort: nextMsg.effort,
      retryContext: nextMsg.retryContext,
    };
    const agentName = getAgentLabel(nextMsg.agent || '');
    label.textContent = `${agentName} · ${nextMsg.model || 'Model bawaan CLI'} · ${nextMsg.effort || 'bawaan'}`;

    const isStreaming = nextMsg.status === 'streaming';
    const isThinking = isStreaming && !nextMsg.text;
    label.classList.toggle('is-thinking', isThinking);
    thinkingDots.hidden = !isThinking;

    copyText = nextMsg.text || '';
    copy.hidden = !copyText;
    remember.hidden = !copyText || !handlers.onRemember;

    const status = Object.hasOwn(statusLabels, nextMsg.status) ? nextMsg.status : '';
    const statusText = statusLabels[status] ?? '';
    if (statusBadge.textContent !== statusText) {
      statusBadge.textContent = statusText;
      statusBadge.dataset.state = status;
      statusBadge.hidden = !statusText;
    }

    if (isStreaming) {
      const startTs = nextMsg.startedAt || nextMsg.createdAt || Date.now();
      const refreshElapsed = () => {
        workLabel.textContent = formatWorkDuration(Date.now() - startTs);
      };
      workLabel.hidden = false;
      if (timerId === null) {
        refreshElapsed();
        timerId = setInterval(refreshElapsed, 1000);
      }
    } else {
      stopTimer();
      workLabel.hidden = typeof nextMsg.durationMs !== 'number';
      if (!workLabel.hidden) workLabel.textContent = formatWorkDuration(nextMsg.durationMs);
    }

    timeline.update(copyText, nextMsg.steps || [], isStreaming);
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
      limitText.textContent = blocked
        ? `Kuota ${agentName} habis.${resetInfo}${suggestion ? '' : ' Ganti agen di kotak pesan untuk melanjutkan.'} `
        : `Kuota ${agentName} mendekati batas.${resetInfo} `;
      limitBtn.hidden = !suggestion;
      if (suggestion) {
        limitBtn.dataset.agent = suggestion;
        limitBtn.textContent = `Lanjutkan dengan ${getAgentLabel(suggestion)}`;
      }
    } else {
      limitBox.hidden = true;
    }

    // Error
    retryBtn.hidden = !nextMsg.retryContext;
    if (nextMsg.error) {
      errorBox.hidden = false;
      const prefix = nextMsg.error.code ? `[${nextMsg.error.code}] ` : '';
      errorText.textContent = `${prefix}${nextMsg.error.message}`;
    } else {
      errorBox.hidden = true;
    }

    // Usage
    if (nextMsg.usage && nextMsg.status !== 'streaming') {
      const inTok = nextMsg.usage.inputTokens ?? 0;
      const outTok = nextMsg.usage.outputTokens ?? 0;
      if (inTok > 0 || outTok > 0) {
        usageEl.textContent = `Token: ${inTok.toLocaleString('id-ID')} masuk · ${outTok.toLocaleString('id-ID')} keluar`;
        usageEl.hidden = false;
      } else {
        usageEl.hidden = true;
      }
    } else {
      usageEl.hidden = true;
    }
  }

  update(msg);
  return { el: article, update, cleanup: stopTimer };
}

