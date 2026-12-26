import { t } from '../core/i18n/index.js';
import type { BlockSource, PermissionBlock } from '../core/permission-block.js';
import type { MessageQuestion } from './turn-outcome.js';
import type { ChatMessage, MessageDenial } from './state.js';
// Chat cards for a finished turn: "Butuh jawaban" questions and "Terblokir oleh izin" recovery.

type MemoryAction = NonNullable<ChatMessage['memoryAction']>;
// Usage fields read here; usageScope is not on ChatMessage['usage'] yet.
type CardUsage = NonNullable<ChatMessage['usage']> & { usageScope?: string };

/** Handlers the turn cards call. Message nodes pass a superset of these. */
export interface TurnCardHandlers {
  onMemoryAction?: (messageId: string, approve: boolean) => Promise<unknown> | void;
  onAnswerQuestion?: (messageId: string, answer: string) => Promise<boolean> | boolean;
  onDismissQuestion?: (messageId: string) => void;
  onRecoverPermission?: (messageId: string, action: string, scope?: 'turn' | 'chat') => Promise<string | void> | void;
  onRetry?: (messageId: string) => void;
}

/** Message fields the blocked card reads. A `blocked: null` copy is passed while a block is being hidden. */
export interface BlockedCardMessage {
  denials?: MessageDenial[];
  notes?: string[];
  usage?: CardUsage | null;
  blocked?: PermissionBlock | null;
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className = '', text = ''): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

function button(text: string, onClick: () => void, className = 'panel-btn-primary'): HTMLButtonElement {
  const node = el('button', className, text);
  node.type = 'button';
  node.addEventListener('click', onClick);
  return node;
}

/** Read a label table by key; unknown or missing keys give undefined. */
function label(table: Record<string, string>, key: string | undefined): string | undefined {
  return key !== undefined && Object.hasOwn(table, key) ? table[key] : undefined;
}

const MEMORY_TITLES: Record<string, string> = { add: 'Tambah memori', edit: 'Ubah memori', remove: 'Hapus memori' };
const MEMORY_SCOPES: Record<string, string> = { session: 'Sesi', project: 'Proyek', global: 'Global' };
const MEMORY_STATUS_TEXT: Record<string, string> = {
  applied: 'Perubahan disimpan.', dismissed: 'Dibatalkan.',
  applying: 'Status belum dikonfirmasi. Periksa panel Memori.', failed: 'Perubahan gagal.',
};
const MEMORY_STATE_LABELS: Record<string, string> = {
  pending: 'Menunggu persetujuan', applied: 'Disimpan', dismissed: 'Dibatalkan',
  applying: 'Belum dikonfirmasi', failed: 'Gagal',
};

export function createMemoryActionCard(handlers: TurnCardHandlers, getMessageId: () => string) {
  const card = el('section', 'turn-card memory-action-card');
  card.hidden = true;
  card.setAttribute('aria-label', 'Permintaan memori');
  let lastKey = '';
  function update(action: MemoryAction | null | undefined, error?: string | null) {
    const key = JSON.stringify([action, error]);
    if (key === lastKey) return;
    lastKey = key;
    card.hidden = !action && !error;
    const title = action ? label(MEMORY_TITLES, action.action) : undefined;
    const scope = action ? label(MEMORY_SCOPES, action.scope) : undefined;
    const status = el('p', 'turn-card-status', error || label(MEMORY_STATUS_TEXT, action?.status) || '');
    status.setAttribute('role', 'status');
    status.hidden = !status.textContent;
    if (action?.status) card.dataset.state = action.status;
    else delete card.dataset.state;
    const children: HTMLElement[] = [el('div', 'turn-card-title', title && scope ? `${title} · ${scope}` : 'Aksi StasiunAI')];
    // Bold state label: a request still waiting for approval reads differently from one already settled.
    const state = label(MEMORY_STATE_LABELS, action?.status);
    if (state) children.push(el('p', 'turn-card-state', state));
    if (action?.previous) children.push(el('p', 'turn-card-text', action.previous));
    if (action?.text) children.push(el('p', 'turn-card-text', action.text));
    if (action?.status === 'pending' && handlers.onMemoryAction) {
      const controls = el('div', 'turn-card-actions');
      const setControlsDisabled = (disabled: boolean) => {
        for (const node of Array.from(controls.children)) (node as HTMLButtonElement).disabled = disabled;
      };
      async function submit(approve: boolean) {
        setControlsDisabled(true);
        status.textContent = 'Memproses…';
        status.hidden = false;
        try { await handlers.onMemoryAction?.(getMessageId(), approve); }
        catch (failure) {
          if (card.contains(status)) {
            const raw = (failure as { message?: unknown } | null | undefined)?.message;
            status.textContent = (raw ? String(raw) : '') || 'Aksi memori gagal.';
            setControlsDisabled(false);
          }
        }
      }
      controls.append(button(action.action === 'remove' ? 'Hapus' : 'Simpan', () => void submit(true)),
        button('Batal', () => void submit(false), 'panel-btn-ghost'));
      children.push(controls);
    }
    card.replaceChildren(...children, status);
  }
  return { el: card, update };
}

export function createQuestionCard(handlers: TurnCardHandlers, getMessageId: () => string) {
  const card = el('section', 'turn-card question-card');
  card.hidden = true;
  card.setAttribute('aria-label', t('chat.ui.19'));
  let lastKey = '';

  function setCardControlsDisabled(disabled: boolean) {
    card.querySelectorAll<HTMLButtonElement | HTMLTextAreaElement>('button, textarea')
      .forEach(node => { node.disabled = disabled; });
  }

  function update(question: MessageQuestion | null | undefined) {
    const key = question ? JSON.stringify([question.id, question.status, question.answer, question.prompt]) : '';
    if (key === lastKey) return;
    lastKey = key;
    card.hidden = !question;
    if (!question) return card.replaceChildren();
    const pending = question.status === 'pending';
    // 'answering' is set while a reply is in flight; it is not in MessageQuestion's union yet.
    const phase: string = question.status;
    const header = el('div', 'turn-card-header');
    const title = el('div', 'turn-card-title', pending || phase === 'answering' ? t('chat.ui.19')
      : phase === 'answered' ? t('chat.ui.40') : t('chat.ui.41'));
    header.append(title);
    const prompt = el('p', 'turn-card-text', question.prompt);
    const children: HTMLElement[] = [header, prompt];
    if (!pending) {
      if (question.answer) children.push(el('p', 'turn-card-answer', t('extra.dynamic.6', { answer: question.answer })));
      card.dataset.state = question.status;
      return card.replaceChildren(...children);
    }
    card.dataset.state = 'pending';
    header.append(button(t('chat.ui.42'), () => handlers.onDismissQuestion?.(getMessageId()), 'turn-card-dismiss'));
    const status = el('p', 'turn-card-status');
    status.setAttribute('role', 'status');
    status.hidden = true;
    let busy = false;
    async function submit(answer: string) {
      if (busy || !answer.trim()) return;
      busy = true;
      setCardControlsDisabled(true);
      status.textContent = t('chat.ui.43');
      status.hidden = false;
      try {
        const accepted = await handlers.onAnswerQuestion?.(getMessageId(), answer);
        status.textContent = accepted === false ? t('chat.ui.44') : '';
        status.hidden = !status.textContent;
      } catch {
        status.textContent = t('chat.ui.45');
        status.hidden = false;
        busy = false;
        setCardControlsDisabled(false);
      }
    }
    if (question.options.length) {
      const options = el('div', 'question-options');
      for (const option of question.options) options.append(button(option, () => void submit(option), 'question-option'));
      children.push(options);
    }
    const form = el('form', 'question-form');
    const wrap = el('div', 'question-input-wrap');
    const input = el('textarea', 'question-input');
    input.rows = 1;
    input.placeholder = question.options.length ? t('chat.ui.46') : t('chat.ui.47');
    input.setAttribute('aria-label', t('chat.ui.48'));
    const send = el('button', 'question-submit-btn', t('chat.ui.49'));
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

// Getters keep the labels in the active locale at render time.
const SOURCE_TITLES: Record<BlockSource, string> = {
  get preset() { return t('chat.ui.60'); },
  get desktop() { return t('chat.ui.61'); },
  get host() { return t('chat.ui.62'); },
};

export function createBlockedCard(handlers: TurnCardHandlers, getMessageId: () => string) {
  const card = el('section', 'turn-card blocked-card');
  card.hidden = true;
  let lastKey = '';
  let confirming = false;
  let desktopReady = false;
  let current: PermissionBlock | null = null;
  let currentMessage: BlockedCardMessage | null = null;

  function render() {
    const blocked = current;
    if (!blocked) return card.replaceChildren();
    // "resolved" means the user changed the permission and a retry started; it is not a refusal anymore.
    const resolved = blocked.state === 'resolved';
    const title = blocked.state === 'blocked' ? t('chat.ui.5')
      : resolved ? t('chat.ui.50') : t('chat.ui.51');
    const children: HTMLElement[] = [
      el('div', 'turn-card-title', title),
      el('p', 'turn-card-text', resolved ? t('chat.ui.52') : blocked.message),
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
            button(t('chat.ui.53'), () => {
              confirming = false;
              void handlers.onRecoverPermission?.(getMessageId(), targetPerm, 'turn');
            }),
            button(t('chat.ui.54'), () => {
              confirming = false;
              void handlers.onRecoverPermission?.(getMessageId(), targetPerm, 'chat');
            }, 'panel-btn-ghost'),
            button(t('chat.ui.55'), () => { confirming = false; render(); }, 'panel-btn-ghost'),
          );
        } else {
          actions.append(button(t('chat.ui.56'), () => { confirming = true; render(); }));
        }
      }
      if (blocked.actions.includes('manage-desktop')) {
        actions.append(button(t('chat.ui.57'), async () => {
          const state = await handlers.onRecoverPermission?.(getMessageId(), 'manage-desktop');
          desktopReady = state === 'granted';
          render();
        }));
        if (desktopReady) actions.append(button(t('chat.ui.14'), () => handlers.onRetry?.(getMessageId())));
      }
      if (blocked.actions.includes('open-settings')) {
        actions.append(button(t('chat.ui.58'), () => void handlers.onRecoverPermission?.(getMessageId(), 'open-settings'), 'panel-btn-ghost'));
      }
      if (actions.children.length) children.push(actions);
    }
    const details = el('details', 'turn-card-details');
    details.append(el('summary', '', t('chat.ui.59')));
    const lines = [
      t('chat.permission_source', { source: SOURCE_TITLES[blocked.source] ?? blocked.source }),
      ...(currentMessage?.denials ?? []).map(item => t('chat.permission_denied', { tool: item.tool, path: item.path ? ` · ${item.path}` : '' })),
      ...(currentMessage?.notes ?? []),
    ];
    const usage = currentMessage?.usage;
    if (usage) lines.push(t(usage.usageScope === 'session' ? 'usage.session_tokens' : 'chat.permission_tokens', { input: usage.inputTokens ?? 0, output: usage.outputTokens ?? 0 }));
    details.append(el('pre', 'turn-card-log', lines.join('\n')));
    children.push(details);
    card.dataset.state = blocked.state;
    card.replaceChildren(...children);
  }

  function update(message: BlockedCardMessage | null | undefined) {
    const blocked = message?.blocked ?? null;
    const key = blocked ? JSON.stringify([blocked, message?.denials?.length, message?.notes?.length, message?.usage]) : '';
    currentMessage = message ?? null;
    if (key === lastKey) return;
    lastKey = key;
    current = blocked;
    card.hidden = !blocked;
    render();
  }

  return { el: card, update };
}
