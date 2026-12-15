// Chat message stream renderer with incremental Shadow DOM Markdown updates,
// loading skeleton, thinking/work-duration indicator, collapsible agent steps, and retryable errors.

import { createIcon } from './icons.js';
import { createMessageNode } from './message-node.js';

const QUICK_SUGGESTIONS = [
  { icon: /** @type {const} */ ('folder-open'), text: 'Jelaskan struktur folder proyek ini secara ringkas.' },
  { icon: /** @type {const} */ ('code'), text: 'Bantu tinjau perubahan terakhir dan temukan potensi bug.' },
  { icon: /** @type {const} */ ('list'), text: 'Buatkan rencana implementasi fitur baru langkah demi langkah.' },
];

/**
 * Create the messages stream component.
 * @param {HTMLElement} container
 * @param {{
 *   onQuickPrompt: (text: string) => void,
 *   onRetry: (messageId: string) => void,
 * }} handlers
 */
export function createMessagesView(container, handlers) {
  container.className = 'messages-scroll';

  const inner = document.createElement('div');
  inner.className = 'messages-inner';
  container.replaceChildren(inner);

  /** @type {Map<string, { el: HTMLElement, update: (msg: any) => void, cleanup?: () => void }>} */
  const renderedNodes = new Map();
  let lastConversation;
  let lastDemoMode;
  let lastLoaded = false;
  let userNearBottom = true;

  container.addEventListener('scroll', () => {
    const distance = container.scrollHeight - container.scrollTop - container.clientHeight;
    userNearBottom = distance < 96;
  }, { passive: true });

  function scrollToBottom(force = false) {
    const readingSteps = document.activeElement?.closest?.('.work-block[open]');
    if (force || (userNearBottom && !(readingSteps && container.contains(readingSteps)))) {
      container.scrollTop = container.scrollHeight;
    }
  }

  // Content can grow after rendering, for example when an image finishes loading.
  const observesLayout = typeof ResizeObserver === 'function';
  if (observesLayout) {
    const layout = new ResizeObserver(() => scrollToBottom());
    layout.observe(inner);
  }

  function clearRenderedNodes() {
    for (const record of renderedNodes.values()) record.cleanup?.();
    renderedNodes.clear();
  }

  /**
   * Build the 3-line loading skeleton shown while conversation history loads.
   */
  function buildSkeleton() {
    const wrap = document.createElement('div');
    wrap.className = 'history-skeleton';
    wrap.setAttribute('role', 'status');
    wrap.setAttribute('aria-label', 'Memuat riwayat percakapan…');
    for (const width of ['68%', '92%', '54%']) {
      const line = document.createElement('div');
      line.className = 'skeleton-line';
      line.style.width = width;
      wrap.appendChild(line);
    }
    return wrap;
  }

  /**
   * Build the empty welcome state with centered 28px title and left-aligned icon suggestion rows.
   * @param {boolean} isDemo
   */
  function buildEmptyState(isDemo) {
    const wrap = document.createElement('div');
    wrap.className = 'empty-state';

    const title = document.createElement('h1');
    title.className = 'empty-title';
    title.textContent = 'Mau mengerjakan apa hari ini?';

    const subtitle = document.createElement('p');
    subtitle.className = 'empty-subtitle';
    subtitle.textContent = isDemo
      ? 'Anda sedang di mode demo. Kirim pesan untuk mencoba alur streaming, langkah kerja, dan perpindahan agen.'
      : 'Pilih agen, model, dan folder kerja di bawah untuk mulai bercakap.';

    const list = document.createElement('div');
    list.className = 'suggestion-list';
    for (const item of QUICK_SUGGESTIONS) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'suggestion-row';
      btn.append(
        createIcon(item.icon, { size: 15, className: 'suggestion-row-icon' }),
        Object.assign(document.createElement('span'), { textContent: item.text }),
      );
      btn.addEventListener('click', () => handlers.onQuickPrompt(item.text));
      list.appendChild(btn);
    }

    wrap.append(title, subtitle, list);
    return wrap;
  }

  /**
   * Render active conversation messages incrementally.
   * @param {import('./state.js').Conversation} conv
   * @param {boolean} isDemo
   */
  function render(conv, isDemo) {
    const switchedConv = conv !== lastConversation;
    const historyBecameReady = conv.loaded && !lastLoaded;
    lastLoaded = conv.loaded;
    if (switchedConv) {
      lastConversation = conv;
      userNearBottom = true;
      clearRenderedNodes();
      inner.replaceChildren();
    }

    if (!conv.loaded) {
      clearRenderedNodes();
      if (conv.loadError) {
        const status = inner.querySelector('.history-status') ?? document.createElement('p');
        status.className = 'history-status';
        status.setAttribute('role', 'status');
        status.textContent = conv.loadError;
        if (!status.parentElement) inner.replaceChildren(status);
      } else if (!inner.querySelector('.history-skeleton')) {
        inner.replaceChildren(buildSkeleton());
      }
      return;
    }

    inner.querySelector('.history-skeleton')?.remove();
    inner.querySelector('.history-status')?.remove();

    if (conv.messages.length === 0) {
      if (lastDemoMode !== isDemo || !inner.querySelector('.empty-state')) {
        clearRenderedNodes();
        inner.replaceChildren(buildEmptyState(isDemo));
      }
      lastDemoMode = isDemo;
      return;
    }

    // Remove empty state if messages arrived
    inner.querySelector('.empty-state')?.remove();

    const activeIds = new Set(conv.messages.map(message => message.id));
    for (const [id, record] of renderedNodes.entries()) {
      if (!activeIds.has(id)) {
        record.cleanup?.();
        record.el.remove();
        renderedNodes.delete(id);
      }
    }

    conv.messages.forEach((message, index) => {
      let record = renderedNodes.get(message.id);
      if (record) {
        record.update(message);
      } else {
        record = createMessageNode(message, handlers);
        renderedNodes.set(message.id, record);
      }
      const current = inner.children[index] ?? null;
      if (current !== record.el) inner.insertBefore(record.el, current);
    });

    scrollToBottom(switchedConv || historyBecameReady);
  }

  /** @param {import('./state.js').ChatMessage} message */
  function updateMessage(message) {
    const record = renderedNodes.get(message.id);
    if (!record) return;
    record.update(message);
    if (!observesLayout) scrollToBottom();
  }

  return { render, updateMessage, scrollToBottom };
}
