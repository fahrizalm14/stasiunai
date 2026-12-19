import { t, getLocale } from '../core/i18n/index.js';
// Chat message stream renderer with incremental Shadow DOM Markdown updates,
// loading skeleton, thinking/work-duration indicator, collapsible agent steps, and retryable errors.

import { createMessageNode } from './message-node.js';
import { createIcon } from './icons.js';

/**
 * Create the messages stream component.
 * @param {HTMLElement} container
 * @param {{
 *   onRetry: (messageId: string) => void,
 *   onRecoverSession?: (messageId: string) => void,
 * }} handlers
 */
export function createMessagesView(container, handlers) {
  container.className = 'messages-pane';

  const scroller = document.createElement('div');
  scroller.className = 'messages-scroll';
  scroller.tabIndex = 0;
  scroller.setAttribute('role', 'region');
  scroller.setAttribute('aria-label', t('chat.ui.21'));

  const inner = document.createElement('div');
  inner.className = 'messages-inner';
  scroller.append(inner);

  const jump = document.createElement('button');
  jump.type = 'button';
  jump.className = 'messages-jump';
  jump.hidden = true;
  const jumpLabel = document.createElement('span');
  jumpLabel.className = 'messages-jump-label';
  jumpLabel.textContent = t('chat.ui.22');
  const badge = document.createElement('span');
  badge.className = 'messages-jump-count';
  badge.setAttribute('aria-hidden', 'true');
  badge.hidden = true;
  const arrows = document.createElement('span');
  arrows.className = 'messages-jump-arrows';
  arrows.append(createIcon('chevron-down', { size: 20, strokeWidth: 2.2 }),
    createIcon('chevron-down', { size: 20, strokeWidth: 2.2 }));
  jump.append(arrows, jumpLabel, badge);
  container.replaceChildren(scroller, jump);

  /** @type {Map<string, { el: HTMLElement, update: (msg: any) => void, cleanup?: () => void }>} */
  const renderedNodes = new Map();
  let lastConversation;
  let renderedLocale = getLocale();
  let lastLoaded = false;
  const readingPositions = new WeakMap();
  const bottomTolerance = 12;
  let userNearBottom = true;
  /** New messages that arrived while the user was reading older parts of the chat. */
  const unseenNewIds = new Set();
  /** Existing messages whose latest text changed while the user was scrolled away. */
  const unseenUpdatedIds = new Set();
  let latestMessageId;
  let latestMessageText;

  const distanceFromBottom = () => scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight;

  function clearUnseen() {
    unseenNewIds.clear();
    unseenUpdatedIds.clear();
  }

  function syncJumpButton() {
    const count = unseenNewIds.size + unseenUpdatedIds.size;
    const hasUnseen = count > 0;
    const hidden = userNearBottom && !hasUnseen;
    if (jump.hidden !== hidden) jump.hidden = hidden;
    const parts = [];
    if (unseenNewIds.size) parts.push(t('extra.dynamic.3', { count: unseenNewIds.size }));
    if (unseenUpdatedIds.size) parts.push(t('extra.dynamic.4', { count: unseenUpdatedIds.size }));
    const label = parts.join(' · ') || t('chat.ui.22');
    const accessibleLabel = hasUnseen ? `${t('chat.ui.22')}, ${label}` : label;
    if (jump.getAttribute('aria-label') === accessibleLabel) return;
    jump.setAttribute('aria-label', accessibleLabel);
    jumpLabel.textContent = label;
    jump.dataset.unseen = String(hasUnseen);
    badge.hidden = !hasUnseen;
    badge.textContent = count > 99 ? '99+' : String(count);
  }

  // The composer can hide the pane before the next conversation renders.
  // Remember the last visible position while the scroll metrics are still valid.
  function trackPosition() {
    if (!scroller.clientHeight) return;
    userNearBottom = distanceFromBottom() <= bottomTolerance;
    if (userNearBottom) clearUnseen();
    if (lastLoaded) {
      if (userNearBottom) readingPositions.delete(lastConversation);
      else readingPositions.set(lastConversation, scroller.scrollTop);
    }
    syncJumpButton();
  }

  scroller.addEventListener('scroll', trackPosition, { passive: true });

  function shouldFollowBottom() {
    const readingSteps = document.activeElement?.closest?.('.work-block[open]');
    return userNearBottom && !(readingSteps && scroller.contains(readingSteps));
  }

  function scrollToBottom(force = false) {
    if (force || shouldFollowBottom()) {
      scroller.scrollTop = scroller.scrollHeight;
      userNearBottom = true;
      readingPositions.delete(lastConversation);
      clearUnseen();
      syncJumpButton();
    } else trackPosition();
  }

  let jumpFrame;
  function cancelJump() {
    if (jumpFrame !== undefined) cancelAnimationFrame(jumpFrame);
    jumpFrame = undefined;
    jump.classList.remove('is-jumping');
  }

  for (const event of ['wheel', 'touchstart', 'pointerdown', 'keydown']) {
    scroller.addEventListener(event, cancelJump, { passive: true });
  }

  jump.addEventListener('click', () => {
    cancelJump();
    scroller.focus({ preventScroll: true });
    if (!globalThis.matchMedia?.('(prefers-reduced-motion: no-preference)').matches) {
      scrollToBottom(true);
      return;
    }
    jump.classList.add('is-jumping');
    const start = scroller.scrollTop;
    const duration = Math.min(540, 200 + Math.max(0, distanceFromBottom()) / 10);
    let startedAt;
    // Recalculate the destination as streamed text and images change the height.
    function advance(now) {
      startedAt ??= now;
      const progress = Math.min(1, (now - startedAt) / duration);
      if (progress === 1) {
        cancelJump();
        scrollToBottom(true);
        return;
      }
      const end = scroller.scrollHeight - scroller.clientHeight;
      const eased = progress < 0.5 ? 4 * progress ** 3 : 1 - 4 * (1 - progress) ** 3;
      scroller.scrollTop = start + (end - start) * eased;
      jumpFrame = requestAnimationFrame(advance);
    }
    jumpFrame = requestAnimationFrame(advance);
  });

  // Content can grow after rendering, for example when an image finishes loading.
  const observesLayout = typeof ResizeObserver === 'function';
  if (observesLayout) {
    const layout = new ResizeObserver(() => scrollToBottom());
    layout.observe(scroller);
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
    wrap.setAttribute('aria-label', t('chat.ui.23'));
    for (const width of ['68%', '92%', '54%']) {
      const line = document.createElement('div');
      line.className = 'skeleton-line';
      line.style.width = width;
      wrap.appendChild(line);
    }
    return wrap;
  }

  /**
   * Render active conversation messages incrementally.
   * @param {import('./state.js').Conversation} conv
   */
  function render(conv) {
    const localeChanged = renderedLocale !== getLocale();
    renderedLocale = getLocale();
    if (localeChanged) {
      scroller.setAttribute('aria-label', t('chat.ui.21'));
    }
    const switchedConv = localeChanged || conv !== lastConversation;
    const historyBecameReady = conv.loaded && !lastLoaded;
    lastLoaded = conv.loaded;
    if (switchedConv || !conv.loaded) cancelJump();
    if (switchedConv) {
      clearUnseen();
      lastConversation = conv;
      userNearBottom = true;
      clearRenderedNodes();
      inner.replaceChildren();
    }

    if (!conv.loaded) {
      userNearBottom = true;
      latestMessageId = undefined;
      latestMessageText = undefined;
      clearUnseen();
      syncJumpButton();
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

    const latest = conv.messages.at(-1);
    const arriving = latest && latest.id !== latestMessageId && !renderedNodes.has(latest.id);
    const latestChanged = latest && (latest.id === latestMessageId
      ? latest.text !== latestMessageText : !renderedNodes.has(latest.id));
    if (!switchedConv && !historyBecameReady && latestChanged && !shouldFollowBottom()) {
      if (arriving) unseenNewIds.add(latest.id);
      else if (latest && !unseenNewIds.has(latest.id)) unseenUpdatedIds.add(latest.id);
    }
    latestMessageId = latest?.id;
    latestMessageText = latest?.text;

    const activeIds = new Set(conv.messages.map(message => message.id));
    for (const [id, record] of renderedNodes.entries()) {
      if (!activeIds.has(id)) {
        record.cleanup?.();
        record.el.remove();
        renderedNodes.delete(id);
        unseenNewIds.delete(id);
        unseenUpdatedIds.delete(id);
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

    const entering = switchedConv || historyBecameReady;
    const savedTop = entering ? readingPositions.get(conv) : undefined;
    if (savedTop !== undefined) {
      scroller.scrollTop = savedTop;
      trackPosition();
    } else {
      scrollToBottom(entering);
    }
  }

  /** @param {import('./state.js').ChatMessage} message */
  function updateMessage(message) {
    const record = renderedNodes.get(message.id);
    if (!record) return;
    if (message.id === latestMessageId && message.text !== latestMessageText) {
      latestMessageText = message.text;
      if (!shouldFollowBottom() && !unseenNewIds.has(message.id)) unseenUpdatedIds.add(message.id);
    }
    record.update(message);
    if (observesLayout) {
      if (!userNearBottom || unseenUpdatedIds.size) syncJumpButton();
    } else scrollToBottom();
  }

  /**
   * Scroll to a message, opening its Work Block. With a step id, also scroll to that step row,
   * which is rendered only once the block has been opened.
   * @param {string} messageId @param {string} [stepId]
   */
  function revealMessage(messageId, stepId) {
    const row = renderedNodes.get(messageId)?.el;
    if (!row) return;
    cancelJump();
    const work = row.querySelector('.work-block');
    if (work) work.open = true;
    row.scrollIntoView?.({ block: 'start' });
    trackPosition();
    if (stepId === undefined || stepId === '') return;
    const findStep = () => [...row.querySelectorAll('[data-step-id]')]
      .find(node => node.dataset.stepId === String(stepId));
    const scrollToStep = () => findStep()?.scrollIntoView?.({ block: 'center' });
    if (findStep()) scrollToStep();
    // The details `toggle` event fires asynchronously, so rows may appear a tick later.
    else setTimeout(scrollToStep, 0);
  }

  return { render, updateMessage, scrollToBottom, revealMessage };
}
