// Chat cards for a finished turn: "Butuh jawaban" questions and "Terblokir oleh izin" recovery.

/** @param {string} tag @param {string} [className] @param {string} [text] */
function el(tag, className = '', text = '') {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

/** @param {string} text @param {() => void} onClick @param {string} [className] */
function button(text, onClick, className = 'panel-btn-primary') {
  const node = el('button', className, text);
  node.type = 'button';
  node.addEventListener('click', onClick);
  return node;
}

/**
 * @param {{ onAnswerQuestion?: (messageId: string, answer: string) => Promise<boolean> | boolean,
 *   onDismissQuestion?: (messageId: string) => void }} handlers
 * @param {() => string} getMessageId
 */
export function createQuestionCard(handlers, getMessageId) {
  const card = el('section', 'turn-card question-card');
  card.hidden = true;
  card.setAttribute('aria-label', 'Butuh jawaban');
  let lastKey = '';

  /** @param {any} question */
  function update(question) {
    const key = question ? JSON.stringify([question.id, question.status, question.answer, question.prompt]) : '';
    if (key === lastKey) return;
    lastKey = key;
    card.hidden = !question;
    if (!question) return card.replaceChildren();
    const pending = question.status === 'pending';
    const header = el('div', 'turn-card-header');
    const title = el('div', 'turn-card-title', pending || question.status === 'answering' ? 'Butuh jawaban'
      : question.status === 'answered' ? 'Sudah dijawab' : 'Pertanyaan dilewati');
    header.append(title);
    const prompt = el('p', 'turn-card-text', question.prompt);
    const children = [header, prompt];
    if (!pending) {
      if (question.answer) children.push(el('p', 'turn-card-answer', `Jawabanmu: ${question.answer}`));
      card.dataset.state = question.status;
      return card.replaceChildren(...children);
    }
    card.dataset.state = 'pending';
    header.append(button('Lewati', () => handlers.onDismissQuestion?.(getMessageId()), 'turn-card-dismiss'));
    const status = el('p', 'turn-card-status');
    status.setAttribute('role', 'status');
    status.hidden = true;
    let busy = false;
    async function submit(answer) {
      if (busy || !answer.trim()) return;
      busy = true;
      card.querySelectorAll('button, textarea').forEach(node => { node.disabled = true; });
      status.textContent = 'Mengirim jawaban…';
      status.hidden = false;
      try {
        const accepted = await handlers.onAnswerQuestion?.(getMessageId(), answer);
        status.textContent = accepted === false ? 'Pertanyaan ini sudah dijawab.' : '';
        status.hidden = !status.textContent;
      } catch {
        status.textContent = 'Gagal mengirim jawaban. Coba lagi.';
        status.hidden = false;
        busy = false;
        card.querySelectorAll('button, textarea').forEach(node => { node.disabled = false; });
      }
    }
    if (question.options.length) {
      const options = el('div', 'question-options');
      for (const option of question.options) options.append(button(option, () => void submit(option), 'question-option'));
      children.push(options);
    }
    const form = el('form', 'question-form');
    const wrap = el('div', 'question-input-wrap');
    const input = /** @type {HTMLTextAreaElement} */ (el('textarea', 'question-input'));
    input.rows = 1;
    input.placeholder = question.options.length ? 'Atau tulis jawaban lain…' : 'Tulis jawabanmu… (Enter untuk kirim)';
    input.setAttribute('aria-label', 'Jawaban');
    const send = el('button', 'question-submit-btn', 'Kirim jawaban');
    send.type = 'submit';
    send.disabled = true;
    const syncInput = () => {
      send.disabled = busy || !input.value.trim();
      if (input.style) {
        input.style.height = 'auto';
        input.style.height = `${Math.min(input.scrollHeight || 36, 140)}px`;
      }
    };
    input.addEventListener('input', syncInput);
    input.addEventListener('keydown', event => {
      if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
        event.preventDefault();
        void submit(input.value);
      }
    });
    wrap.append(input, send);
    form.append(wrap);
    form.addEventListener('submit', event => {
      event.preventDefault();
      void submit(input.value);
    });
    children.push(form, status);
    card.replaceChildren(...children);
  }

  return { el: card, update };
}

const SOURCE_TITLES = {
  preset: 'Preset izin chat',
  desktop: 'Izin akses desktop',
  host: 'Kebijakan sesi atau host',
};

/**
 * @param {{ onRecoverPermission?: (messageId: string, action: string, scope?: 'turn' | 'chat') => Promise<string | void> | void,
 *   onRetry?: (messageId: string) => void }} handlers
 * @param {() => string} getMessageId
 */
export function createBlockedCard(handlers, getMessageId) {
  const card = el('section', 'turn-card blocked-card');
  card.hidden = true;
  let lastKey = '';
  let confirming = false;
  let desktopReady = false;
  /** @type {any} */
  let current = null;
  /** @type {any} */
  let currentMessage = null;

  function render() {
    const blocked = current;
    if (!blocked) return card.replaceChildren();
    // "resolved" means the user changed the permission and a retry started; it is not a refusal anymore.
    const resolved = blocked.state === 'resolved';
    const title = blocked.state === 'blocked' ? 'Terblokir oleh izin'
      : resolved ? 'Izin sudah diubah' : 'Izin ditolak pada satu langkah';
    const children = [
      el('div', 'turn-card-title', title),
      el('p', 'turn-card-text', resolved ? 'Percobaan ulang dengan izin baru sudah dimulai.' : blocked.message),
    ];
    if (blocked.state === 'blocked') {
      const actions = el('div', 'turn-card-actions');
      if (blocked.actions.includes('change-permission')) {
        // Only Plan can be escalated, and it escalates to Auto.
        const targetPerm = 'edit';
        const permLabel = 'Auto';
        if (confirming) {
          children.push(el('p', 'turn-card-text', `Pilih cakupan izin ${permLabel} untuk ${blocked.folder || 'folder kerja chat'}. `
            + 'Prompt dan lampiran yang sama dikirim ulang.'));
          actions.append(
            button('Untuk giliran ini', () => {
              confirming = false;
              void handlers.onRecoverPermission?.(getMessageId(), targetPerm, 'turn');
            }),
            button('Untuk chat ini', () => {
              confirming = false;
              void handlers.onRecoverPermission?.(getMessageId(), targetPerm, 'chat');
            }, 'panel-btn-ghost'),
            button('Batal', () => { confirming = false; render(); }, 'panel-btn-ghost'),
          );
        } else {
          actions.append(button('Ubah izin dan coba lagi', () => { confirming = true; render(); }));
        }
      }
      if (blocked.actions.includes('manage-desktop')) {
        actions.append(button('Kelola izin', async () => {
          const state = await handlers.onRecoverPermission?.(getMessageId(), 'manage-desktop');
          desktopReady = state === 'granted';
          render();
        }));
        if (desktopReady) actions.append(button('Coba lagi', () => handlers.onRetry?.(getMessageId())));
      }
      if (blocked.actions.includes('open-settings')) {
        actions.append(button('Buka pengaturan izin', () => void handlers.onRecoverPermission?.(getMessageId(), 'open-settings'), 'panel-btn-ghost'));
      }
      if (actions.children.length) children.push(actions);
    }
    const details = el('details', 'turn-card-details');
    details.append(el('summary', '', 'Detail teknis'));
    const lines = [
      `Sumber: ${SOURCE_TITLES[blocked.source] ?? blocked.source}`,
      ...(currentMessage?.denials ?? []).map(item => `Ditolak: ${item.tool}${item.path ? ` · ${item.path}` : ''}`),
      ...(currentMessage?.notes ?? []),
    ];
    const usage = currentMessage?.usage;
    if (usage) {
      const label = usage.usageScope === 'session' ? 'Total token sesi' : 'Token';
      lines.push(`${label}: ${usage.inputTokens ?? 0} masuk · ${usage.outputTokens ?? 0} keluar`);
    }
    details.append(el('pre', 'turn-card-log', lines.join('\n')));
    children.push(details);
    card.dataset.state = blocked.state;
    card.replaceChildren(...children);
  }

  /** @param {any} message */
  function update(message) {
    const blocked = message?.blocked ?? null;
    const key = blocked ? JSON.stringify([blocked, message.denials?.length, message.notes?.length, message.usage]) : '';
    currentMessage = message;
    if (key === lastKey) return;
    lastKey = key;
    current = blocked;
    card.hidden = !blocked;
    render();
  }

  return { el: card, update };
}
