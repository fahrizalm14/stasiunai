import { panelLabel } from './panel-language.js';
import { t } from '../core/i18n/index.js';
/**
 * Side chat tab in the right panel. Questions are plain text (textContent); answers are Markdown
 * rendered by the same sanitized view as the chat timeline. Nothing here touches the chat history.
 *
 * The header, scroll area, and input form are built once; `render` only replaces the messages, so
 * the typed text, focus, and scroll position survive streaming updates.
 */

import { createIcon } from './icons.js';
import { createMarkdownView } from './markdown.js';
import { createSpinner } from './spinner.js';

/** Distance from the bottom (px) still treated as "following" the newest message. */
const PIN_THRESHOLD = 48;
/** Input grows with its text up to this height, then scrolls. */
const INPUT_MAX_HEIGHT = 140;

export interface SideChatMessageView {
  id: string;
  role: 'user' | 'assistant' | string;
  state?: 'running' | 'error' | 'done' | string;
  agent?: string;
  text: string;
}

export interface SideChatView {
  conversationId: string;
  busy?: boolean;
  messages: SideChatMessageView[];
}

export interface SideChatTabOptions {
  onClose: () => void;
  onSend?: (text: string) => void;
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className = '',
  text = '',
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

export function createSideChatTab(view: HTMLElement, { onClose, onSend = () => {} }: SideChatTabOptions) {
  view.classList.add('panel-tab-view');

  const root = el('section', 'side-chat');
  root.setAttribute('aria-label', 'Side chat');

  // Header: identity on the left, close control on the right.
  const header = el('header', 'side-chat-header');
  const heading = el('div', 'side-chat-heading');
  const titleText = el('div', 'side-chat-title-text');
  const title = el('strong', 'side-chat-title', 'Side chat');
  const subtitle = el('span', 'side-chat-subtitle');
  panelLabel(subtitle, 'textContent', 'side.history');
  titleText.append(title, subtitle);
  const busy = createSpinner({ size: 12, className: 'side-chat-busy' });
  busy.hidden = true;
  heading.append(createIcon('message', { size: 15, className: 'side-chat-title-icon' }), titleText, busy);
  const close = el('button', 'side-chat-close');
  close.type = 'button';
  close.hidden = true;
  panelLabel(close, 'title', 'panel.static.28');
  panelLabel(close, 'aria-label', 'panel.static.28');
  close.append(createIcon('x', { size: 14 }));
  close.addEventListener('click', onClose);
  header.append(heading, close);

  const scroller = el('div', 'side-chat-scroll');

  // Composer-style input: one rounded field with an icon send button.
  const form = el('form', 'side-chat-form');
  const inputWrap = el('div', 'side-chat-input-wrap');
  const input = el('textarea', 'side-chat-input');
  input.rows = 1;
  input.placeholder = t('side.prompt');
  panelLabel(input, 'aria-label', 'panel.static.29');
  const send = el('button', 'side-chat-send');
  send.type = 'submit';
  panelLabel(send, 'title', 'panel.static.30');
  panelLabel(send, 'aria-label', 'panel.static.31');
  send.append(createIcon('arrow-up', { size: 15 }));
  inputWrap.append(input, send);
  const hint = el('p', 'side-chat-hint', 'Enter kirim · Shift+Enter baris baru');
  form.append(inputWrap, hint);

  root.append(header, scroller, form);
  view.append(root);

  /** Markdown views keyed by message id, so streaming updates reuse one node per answer. */
  const answerViews = new Map<string, ReturnType<typeof createMarkdownView>>();
  /** Whether the list should follow new text to the bottom. */
  let pinned = true;
  let isBusy = false;
  let hasChat = false;
  let shownChatId: string | null = null;

  scroller.addEventListener('scroll', () => {
    pinned = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < PIN_THRESHOLD;
  });

  function resizeInput() {
    if (!input.style || typeof input.scrollHeight !== 'number') return;
    input.style.height = 'auto';
    input.style.height = `${Math.min(input.scrollHeight, INPUT_MAX_HEIGHT)}px`;
  }
  input.addEventListener('input', resizeInput);

  function submit() {
    const text = input.value.trim();
    if (!text || isBusy || !hasChat) return;
    onSend(text);
    input.value = '';
    resizeInput();
  }

  form.addEventListener('submit', event => {
    event.preventDefault();
    submit();
  });
  input.addEventListener('keydown', event => {
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      submit();
    }
  });

  function render(chat: SideChatView | null | undefined): void {
    hasChat = Boolean(chat);
    isBusy = Boolean(chat?.busy);
    send.disabled = isBusy || !hasChat;
    input.disabled = !hasChat;
    panelLabel(input, 'placeholder', hasChat ? 'side.prompt' : 'side.no_chat');
    busy.hidden = !isBusy;
    close.hidden = !chat?.messages.length;
    form.classList.toggle('is-busy', isBusy);
    root.classList.toggle('is-empty', !hasChat);
    if (!chat) {
      answerViews.clear();
      shownChatId = null;
      scroller.replaceChildren(emptyNote());
      return;
    }
    if (chat.conversationId !== shownChatId) {
      shownChatId = chat.conversationId;
      pinned = true;
    }

    if (!chat.messages.length) {
      answerViews.clear();
      scroller.replaceChildren(emptyNote());
      return;
    }

    const list = el('ol', 'side-chat-list');
    const live = new Set<string>();
    for (const message of chat.messages) {
      list.append(messageItem(message));
      live.add(message.id);
    }
    for (const id of [...answerViews.keys()]) if (!live.has(id)) answerViews.delete(id);
    scroller.replaceChildren(list);
    if (pinned) scroller.scrollTop = scroller.scrollHeight;
  }

  function messageItem(message: SideChatMessageView) {
    const state = ['running', 'error', 'done'].includes(message.state ?? '') ? message.state : 'done';
    const item = el('li', `side-chat-message side-chat-${message.role} side-chat-${state}`);
    if (message.role === 'user') {
      const bubble = el('div', 'side-chat-bubble');
      bubble.append(bodyFor(message));
      item.append(bubble);
      return item;
    }
    const agentLabel = message.agent === 'codex' ? 'Codex' : message.agent === 'agy' ? 'Antigravity' : 'Claude';
    const meta = el('div', 'side-chat-meta');
    meta.append(createIcon('bot', { size: 13, className: 'side-chat-avatar' }),
      el('span', 'side-chat-label', `${agentLabel} · side chat`));
    if (state === 'running') meta.append(createSpinner({ size: 10 }));
    item.append(meta, bodyFor(message));
    return item;
  }

  function bodyFor(message: SideChatMessageView) {
    const body = el('div', 'side-chat-text');
    if (message.role === 'user' || message.state === 'error') {
      body.textContent = message.text;
      return body;
    }
    // Empty answers while running show a placeholder; the Markdown view takes over once text arrives.
    if (!message.text) {
      body.textContent = message.state === 'running' ? 'Menjawab…' : '';
      return body;
    }
    let md = answerViews.get(message.id);
    if (!md) {
      md = createMarkdownView();
      answerViews.set(message.id, md);
    }
    md.update(message.text, message.state === 'running');
    body.append(md.host);
    return body;
  }

  function emptyNote() {
    const note = el('div', 'side-chat-empty');
    note.append(createIcon('message', { size: 24, className: 'side-chat-empty-icon' }));
    const title = el('p', 'side-chat-empty-title');
    panelLabel(title, 'textContent', 'side.empty_heading');
    note.append(title);
    const help = el('p', 'side-chat-empty-text');
    panelLabel(help, 'textContent', 'side.help');
    note.append(help);
    return note;
  }

  return { render };
}
