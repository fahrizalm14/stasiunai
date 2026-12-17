/**
 * Side chat tab in the right panel. Questions are plain text (textContent); answers are Markdown
 * rendered by the same sanitized view as the chat timeline. Nothing here touches the chat history.
 */

import { createMarkdownView } from './markdown.js';

/**
 * @param {HTMLElement} view Pane element the tab is rendered into.
 * @param {{ onClose: () => void }} options
 */
export function createSideChatTab(view, { onClose }) {
  const root = document.createElement('section');
  root.className = 'side-chat';
  root.setAttribute('aria-label', 'Side chat');
  view.append(root);

  /** Markdown views keyed by message id, so streaming updates reuse one node per answer. @type {Map<string, ReturnType<typeof createMarkdownView>>} */
  const answerViews = new Map();

  /** @param {any} chat */
  function render(chat) {
    root.replaceChildren();
    if (!chat) {
      answerViews.clear();
      root.append(emptyNote());
      return;
    }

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
    root.append(header);

    if (!chat.messages.length) {
      root.append(emptyNote());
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
    root.append(list);
    list.lastElementChild?.scrollIntoView?.({ block: 'nearest' });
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
    note.textContent = 'Ketik /btw <pertanyaan> di composer untuk bertanya tanpa masuk ke riwayat chat.';
    return note;
  }

  return { render };
}
