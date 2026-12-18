/**
 * Side chat tab in the right panel. Questions are plain text (textContent); answers are Markdown
 * rendered by the same sanitized view as the chat timeline. Nothing here touches the chat history.
 *
 * The header, scroll area, and input form are built once; `render` only replaces the messages, so
 * the typed text, focus, and scroll position survive streaming updates.
 */

import { createMarkdownView } from './markdown.js';

/** Distance from the bottom (px) still treated as "following" the newest message. */
const PIN_THRESHOLD = 48;

/**
 * @param {HTMLElement} view Pane element the tab is rendered into.
 * @param {{ onClose: () => void, onSend?: (text: string) => void }} options
 */
export function createSideChatTab(view, { onClose, onSend = () => {} }) {
  view.classList.add('panel-tab-view');

  const root = document.createElement('section');
  root.className = 'side-chat';
  root.setAttribute('aria-label', 'Side chat');

  const header = document.createElement('header');
  header.className = 'side-chat-header';
  const title = document.createElement('strong');
  title.textContent = 'Side chat · tidak masuk ke riwayat chat';
  const close = document.createElement('button');
  close.type = 'button';
  close.className = 'side-chat-close';
  close.textContent = 'Tutup side chat';
  close.addEventListener('click', onClose);
  header.append(title, close);

  const scroller = document.createElement('div');
  scroller.className = 'side-chat-scroll';

  const form = document.createElement('form');
  form.className = 'side-chat-form';
  const input = document.createElement('textarea');
  input.className = 'side-chat-input';
  input.rows = 2;
  input.placeholder = 'Tanya di side chat… (Enter kirim, Shift+Enter baris baru)';
  input.setAttribute('aria-label', 'Pertanyaan side chat');
  const send = document.createElement('button');
  send.type = 'submit';
  send.className = 'side-chat-send';
  send.textContent = 'Kirim';
  form.append(input, send);

  root.append(header, scroller, form);
  view.append(root);

  /** Markdown views keyed by message id, so streaming updates reuse one node per answer. @type {Map<string, ReturnType<typeof createMarkdownView>>} */
  const answerViews = new Map();
  /** Whether the list should follow new text to the bottom. */
  let pinned = true;
  let busy = false;
  let shownChatId = null;

  scroller.addEventListener('scroll', () => {
    pinned = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < PIN_THRESHOLD;
  });

  function submit() {
    const text = input.value.trim();
    if (!text || busy) return;
    onSend(text);
    input.value = '';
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

  /** @param {any} chat */
  function render(chat) {
    busy = Boolean(chat?.busy);
    send.disabled = busy;
    header.hidden = !chat;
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

    const list = document.createElement('ol');
    list.className = 'side-chat-list';
    const live = new Set();
    for (const message of chat.messages) {
      const item = document.createElement('li');
      item.className = `side-chat-message side-chat-${message.role} side-chat-${message.state}`;
      const label = document.createElement('span');
      label.className = 'side-chat-label';
      label.textContent = message.role === 'user' ? 'Kamu' : 'Claude (side)';
      item.append(label, bodyFor(message));
      list.append(item);
      live.add(message.id);
    }
    for (const id of [...answerViews.keys()]) if (!live.has(id)) answerViews.delete(id);
    scroller.replaceChildren(list);
    if (pinned) scroller.scrollTop = scroller.scrollHeight;
  }

  /** @param {any} message */
  function bodyFor(message) {
    const body = document.createElement('div');
    body.className = 'side-chat-text';
    if (message.role === 'user') {
      body.textContent = message.text;
      return body;
    }
    if (message.state === 'error') {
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
    const note = document.createElement('p');
    note.className = 'side-chat-empty';
    note.textContent = 'Ketik /btw <pertanyaan> di composer atau tulis di kolom bawah untuk bertanya tanpa masuk ke riwayat chat.';
    return note;
  }

  return { render };
}
