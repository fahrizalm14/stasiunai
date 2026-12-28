// Phone composer: the desktop composer card reduced to a draft, the turn dock and one send/stop button.
import { t } from '../core/i18n/index.js';
import { getAgentLabel } from './agents.js';
import { createAgentIcon, createIcon } from './icons.js';
import { createUiButton, createUiElement, createUiTextarea } from './primitives.js';
import { formatCwdLabel } from './time.js';
import { createTurnDock } from './turn-dock.js';
import type { Conversation } from './state.js';

export interface RemoteComposerHandlers {
  /** Resolves to false when the Mac did not receive the message; the draft is then kept. */
  onSend: (conversationId: string, text: string) => Promise<boolean>;
  onStop: (conversationId: string) => Promise<boolean>;
  onAnswerApproval: (conversationId: string, approvalId: string, allow: boolean) => void;
  onAnswerQuestion: (conversationId: string, messageId: string, answer: string) => Promise<boolean>;
  onDismissQuestion: (conversationId: string, messageId: string) => void;
}

export function createRemoteComposer(handlers: RemoteComposerHandlers) {
  const el = createUiElement('div', 'composer-shell');
  const inner = createUiElement('div', 'composer-inner');
  const frame = createUiElement('div', 'composer-frame');
  const card = createUiElement('div', 'composer-card');
  const context = createUiElement('div', 'composer-context');
  const folder = createUiElement('span', 'composer-pill pill-folder');
  const folderLabel = createUiElement('span', 'pill-label');
  folder.append(createIcon('folder', { size: 14, className: 'pill-icon' }), folderLabel);
  context.append(folder);

  const surface = createUiElement('div', 'composer-surface');
  const dockSlot = createUiElement('div', 'composer-dock-slot');
  const draftArea = createUiElement('div', 'composer-draft-controls');
  const textarea = createUiTextarea('composer-textarea');
  textarea.rows = 1;
  textarea.placeholder = t('composer.placeholder');
  textarea.setAttribute('aria-label', t('composer.aria.message'));

  const bar = createUiElement('div', 'composer-card-bar');
  const barLeft = createUiElement('div', 'composer-card-bar-left');
  const barRight = createUiElement('div', 'composer-card-bar-right');
  const model = createUiElement('span', 'composer-pill pill-model');
  const modelIcon = createUiElement('span', 'pill-icon-slot');
  const modelLabel = createUiElement('span', 'pill-label');
  model.append(modelIcon, modelLabel);
  barLeft.append(model);
  const sendBtn = createUiButton({ variant: 'custom', className: 'btn-send' });
  barRight.append(sendBtn);
  bar.append(barLeft, barRight);
  draftArea.append(textarea, bar);
  surface.append(dockSlot, draftArea);
  card.append(context, surface);
  frame.append(card);
  inner.append(frame);
  el.append(inner);

  const drafts = new Map<string, string>();
  const sending = new Set<string>();
  let conv: Conversation | null = null;
  let online = true;
  let shownAgent = '';

  const dock = createTurnDock({
    onAnswerApproval(messageId, approvalId, allow) {
      const message = conv?.messages.find(item => item.id === messageId);
      if (!conv || !message) return false;
      // Hide the request at once; the next snapshot restores it when the Mac did not get the answer.
      message.approvals = (message.approvals ?? []).filter(item => item.id !== approvalId);
      handlers.onAnswerApproval(conv.id, approvalId, allow);
      return true;
    },
    onAnswerQuestion: (messageId, answer) => conv ? handlers.onAnswerQuestion(conv.id, messageId, answer) : false,
    onDismissQuestion: messageId => { if (conv) handlers.onDismissQuestion(conv.id, messageId); },
  });
  dockSlot.append(dock.el);

  function resize(): void {
    textarea.style.height = 'auto';
    if (textarea.value) textarea.style.height = `${textarea.scrollHeight}px`;
  }

  function syncButton(): void {
    const hasText = textarea.value.trim() !== '';
    const stop = Boolean(conv?.running) && !hasText;
    const mode = stop ? 'stop' : 'send';
    if (sendBtn.dataset.mode !== mode) {
      sendBtn.dataset.mode = mode;
      sendBtn.classList.toggle('is-stop', stop);
      sendBtn.replaceChildren(stop ? createIcon('square', { size: 18 }) : createIcon('arrow-up', { size: 17, strokeWidth: 2 }));
    }
    const label = stop ? t('composer.stop') : t(conv?.running ? 'composer.queue' : 'composer.send');
    sendBtn.setAttribute('aria-label', label);
    sendBtn.title = label;
    sendBtn.disabled = !conv || !online || sending.has(conv.id) || (!stop && !hasText);
  }

  async function submit(): Promise<void> {
    const target = conv;
    if (!target || sendBtn.disabled) return;
    const text = textarea.value.trim();
    sending.add(target.id);
    syncButton();
    try {
      const ok = text ? await handlers.onSend(target.id, text) : await handlers.onStop(target.id);
      if (!ok || !text) return;
      // The user may have switched chats or kept typing while the request was on its way.
      if (conv?.id !== target.id) {
        if (drafts.get(target.id)?.trim() === text) drafts.delete(target.id);
      } else if (textarea.value.trim() === text) {
        textarea.value = '';
        drafts.delete(target.id);
        resize();
      }
    } finally {
      sending.delete(target.id);
      syncButton();
    }
  }

  textarea.addEventListener('input', () => {
    if (conv) drafts.set(conv.id, textarea.value);
    resize();
    syncButton();
  });
  textarea.addEventListener('keydown', event => {
    if (event.key !== 'Enter' || event.shiftKey || event.isComposing) return;
    // On touch keyboards Enter is the only way to add a line.
    if (window.matchMedia('(hover: none)').matches) return;
    event.preventDefault();
    void submit();
  });
  sendBtn.addEventListener('click', () => void submit());

  return {
    el,
    /** Put a rejected message back, unless the user already wrote something else. */
    restoreDraft(conversationId: string, text: string): void {
      const current = conv?.id === conversationId ? textarea.value : drafts.get(conversationId) ?? '';
      if (current.trim()) return;
      drafts.set(conversationId, text);
      if (conv?.id !== conversationId) return;
      textarea.value = text;
      resize();
      syncButton();
    },
    render(next: Conversation | null, isOnline: boolean): void {
      const switched = next?.id !== conv?.id;
      conv = next;
      online = isOnline;
      el.hidden = !next;
      if (!next) return;
      if (switched) {
        textarea.value = drafts.get(next.id) ?? '';
        resize();
      }
      dock.render(next);
      folder.hidden = !next.loaded;
      folderLabel.textContent = formatCwdLabel(next.cwd);
      if (shownAgent !== next.activeAgent) {
        shownAgent = next.activeAgent;
        modelIcon.replaceChildren(createAgentIcon(next.activeAgent, 15));
      }
      modelLabel.textContent = next.activeModel || getAgentLabel(next.activeAgent);
      syncButton();
    },
  };
}
