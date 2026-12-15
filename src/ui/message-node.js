import { createIcon } from './icons.js';
import { createMarkdownView } from './markdown.js';
import { getAgentLabel } from './agents.js';

const STEP_KIND_LABELS = {
  tool: 'Alat',
  command: 'Perintah',
  file: 'File',
  plan: 'Rencana',
  thinking: 'Berpikir',
};

/**
 * Format duration in milliseconds as Indonesian seconds string ("Bekerja 12 dtk").
 * @param {number} ms
 * @returns {string}
 */
function formatWorkSeconds(ms) {
  const secs = Math.max(1, Math.round(ms / 1000));
  return `Bekerja ${secs} dtk`;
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
    bubble.textContent = msg.text || '';
    row.appendChild(bubble);
    return { el: row, update: () => {} };
  }

  if (msg.role === 'divider') {
    const divider = document.createElement('div');
    divider.className = 'msg-divider';
    const pill = document.createElement('span');
    pill.className = 'msg-divider-pill';
    const targetName = getAgentLabel(msg.toAgent || '');
    const modelPart = msg.toModel ? ` · ${msg.toModel}` : '';
    pill.textContent = `Pindah ke ${targetName}${modelPart}`;
    divider.appendChild(pill);
    return { el: divider, update: () => {} };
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
  thinkingDots.setAttribute('aria-label', 'Sedang berpikir');
  thinkingDots.hidden = true;
  for (let i = 0; i < 3; i += 1) {
    const dot = document.createElement('span');
    dot.className = 'thinking-dot';
    thinkingDots.appendChild(dot);
  }

  const workBtn = document.createElement('button');
  workBtn.type = 'button';
  workBtn.className = 'msg-work-btn';
  workBtn.hidden = true;

  const statusBadge = document.createElement('span');
  statusBadge.className = 'msg-status-badge';
  statusBadge.hidden = true;

  header.append(label, thinkingDots, workBtn, statusBadge);

  // Collapsible steps box
  const stepsDetails = document.createElement('details');
  stepsDetails.className = 'steps-box';
  stepsDetails.hidden = true;

  const stepsSummary = document.createElement('summary');
  stepsSummary.className = 'steps-summary';

  const stepsList = document.createElement('ul');
  stepsList.className = 'steps-list';

  stepsDetails.append(stepsSummary, stepsList);

  workBtn.addEventListener('click', () => {
    if (!stepsDetails.hidden) {
      stepsDetails.open = !stepsDetails.open;
    }
  });

  // Markdown shadow host
  const mdView = createMarkdownView();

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

  article.append(header, stepsDetails, mdView.host, notesEl, limitBox, errorBox, usageEl);

  let lastStepSignature = '';
  /** @type {ReturnType<typeof setInterval> | null} */
  let timerId = null;

  function stopTimer() {
    if (timerId !== null) {
      clearInterval(timerId);
      timerId = null;
    }
  }

  /** @param {import('./state.js').ChatMessage} nextMsg */
  function update(nextMsg) {
    const agentName = getAgentLabel(nextMsg.agent || '');
    label.textContent = `${agentName} · ${nextMsg.model || 'Model bawaan CLI'} · ${nextMsg.effort || 'bawaan'}`;

    const isStreaming = nextMsg.status === 'streaming';
    const isThinking = isStreaming && !nextMsg.text;
    label.classList.toggle('is-thinking', isThinking);
    thinkingDots.hidden = !isThinking;

    const steps = nextMsg.steps || [];

    if (isStreaming) {
      const startTs = nextMsg.startedAt || nextMsg.createdAt || Date.now();
      const refreshElapsed = () => {
        workBtn.textContent = formatWorkSeconds(Date.now() - startTs);
      };
      workBtn.hidden = false;
      workBtn.className = 'msg-work-btn is-live';
      workBtn.disabled = !steps.length;
      refreshElapsed();
      if (timerId === null) {
        timerId = setInterval(refreshElapsed, 1000);
      }
      statusBadge.hidden = true;
    } else {
      stopTimer();
      if (typeof nextMsg.durationMs === 'number') {
        workBtn.hidden = false;
        workBtn.className = steps.length ? 'msg-work-btn is-clickable' : 'msg-work-btn';
        workBtn.disabled = !steps.length;
        workBtn.textContent = steps.length
          ? `${formatWorkSeconds(nextMsg.durationMs)} ›`
          : formatWorkSeconds(nextMsg.durationMs);
      } else {
        workBtn.hidden = true;
      }

      if (nextMsg.status === 'stopped') {
        statusBadge.textContent = 'Dihentikan';
        statusBadge.className = 'msg-status-badge is-stopped';
        statusBadge.hidden = false;
      } else {
        statusBadge.hidden = true;
      }
    }

    // Steps
    if (steps.length > 0) {
      stepsDetails.hidden = false;
      const runningCount = steps.filter((s) => s.state === 'running').length;
      stepsSummary.textContent = runningCount > 0
        ? `${steps.length} langkah (sedang berjalan…)`
        : `${steps.length} langkah`;

      const sig = steps.map((s) => `${s.id}:${s.state}:${s.title}:${s.detail}`).join('|');
      if (sig !== lastStepSignature) {
        lastStepSignature = sig;
        const frag = document.createDocumentFragment();
        for (const step of steps) {
          const li = document.createElement('li');
          li.className = `step-item step-state-${step.state || 'done'}`;

          const top = document.createElement('div');
          top.className = 'step-top';

          const kind = document.createElement('span');
          kind.className = 'step-kind';
          kind.textContent = STEP_KIND_LABELS[step.kind] || 'Langkah';

          const titleSpan = document.createElement('span');
          titleSpan.className = 'step-title';
          titleSpan.textContent = step.title || '';

          top.append(kind, titleSpan);
          li.appendChild(top);

          if (step.detail) {
            const detail = document.createElement('div');
            detail.className = 'step-detail';
            detail.textContent = step.detail;
            li.appendChild(detail);
          }
          frag.appendChild(li);
        }
        stepsList.replaceChildren(frag);
      }
    } else {
      stepsDetails.hidden = true;
    }

    // Metadata-only updates must leave streamed text attached to the message.
    if (nextMsg.text) mdView.update(nextMsg.text);

    const notes = nextMsg.notes?.join('\n') ?? '';
    notesEl.hidden = !notes;
    if (notesEl.textContent !== notes) notesEl.textContent = notes;

    // Limit
    const limit = nextMsg.limit;
    if (limit && ((limit.status && limit.status !== 'allowed') || limit.utilization >= 0.8)) {
      limitBox.hidden = false;
      const resetInfo = nextMsg.limit.resetsAt
        ? ` Reset sekitar ${new Date(nextMsg.limit.resetsAt).toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit' })}.`
        : '';
      limitBox.textContent = `Kuota ${agentName} mendekati atau mencapai batas.${resetInfo} Anda dapat mengganti agen di kotak pesan untuk melanjutkan.`;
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

