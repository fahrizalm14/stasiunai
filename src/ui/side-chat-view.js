/**
 * Side chat panel above the composer. Questions and answers are plain text (textContent), never HTML.
 */

/**
 * @param {HTMLElement} host Element the panel is inserted before (the composer).
 * @param {{ onClose: () => void }} options
 */
export function createSideChatView(host, { onClose }) {
  const root = document.createElement('section');
  root.className = 'side-chat';
  root.setAttribute('aria-label', 'Side chat');
  root.hidden = true;
  host.before(root);

  /** @param {any} chat */
  function render(chat) {
    root.replaceChildren();
    if (!chat) {
      root.hidden = true;
      return;
    }
    root.hidden = false;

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

    const list = document.createElement('ol');
    list.className = 'side-chat-list';
    for (const message of chat.messages) {
      const item = document.createElement('li');
      item.className = `side-chat-message side-chat-${message.role} side-chat-${message.state}`;
      const label = document.createElement('span');
      label.className = 'side-chat-label';
      label.textContent = message.role === 'user' ? 'Kamu' : 'Claude (side)';
      const body = document.createElement('div');
      body.className = 'side-chat-text';
      body.textContent = message.text || (message.state === 'running' ? 'Menjawab…' : '');
      item.append(label, body);
      list.append(item);
    }
    root.append(list);
    list.lastElementChild?.scrollIntoView?.({ block: 'nearest' });
  }

  return { render, element: root };
}
