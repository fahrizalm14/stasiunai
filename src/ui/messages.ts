import { createUiButton } from './primitives.js';
import { t, getLocale } from '../core/i18n/index.js';
// Chat message stream renderer with incremental Shadow DOM Markdown updates,
// loading skeleton, thinking/work-duration indicator, collapsible agent steps, and retryable errors.

import { createMessageNode, type MessageNodeHandlers, type MessageNodeRecord } from './message-node.js';
import { createIcon } from './icons.js';
import { motionAllowed } from './motion.js';
import { createReadingHold } from './reading-hold.js';
import { createScrollChase } from './scroll-chase.js';
import { createReaderScroll, createScrollRoom } from './scroll-follow.js';
import type { ChatMessage, Conversation } from './state.js';

/** Rows laid out for real from a restored reading position down; enough to fill a tall window. */
const ANCHOR_ROWS = 6;

/** Where the reader was: the first visible row's id and how far the viewport sits inside it. */
interface ReadingAnchor {
  top: number;
  id?: string;
  offset?: number;
}

/** Methods the chat view calls on the messages stream. */
export interface MessagesView {
  render: (conv: Conversation) => void;
  updateMessage: (message: ChatMessage) => void;
  scrollToBottom: (force?: boolean, glide?: boolean) => void;
  revealMessage: (messageId: string, stepId?: string) => void;
}

/**
 * Create the messages stream component.
 * @param container Element that receives the scroll pane and jump button.
 * @param handlers Callbacks forwarded to every message node.
 */
export function createMessagesView(container: HTMLElement, handlers: MessageNodeHandlers): MessagesView {
  container.className = 'messages-pane';

  const scroller = document.createElement('div');
  scroller.className = 'messages-scroll';
  scroller.tabIndex = 0;
  scroller.setAttribute('role', 'region');
  scroller.setAttribute('aria-label', t('chat.ui.21'));

  const inner = document.createElement('div');
  inner.className = 'messages-inner';
  scroller.append(inner);

  const jump = createUiButton({ variant: 'custom', className: 'messages-jump' });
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

  const renderedNodes = new Map<string, MessageNodeRecord>();
  let lastConversation: Conversation | undefined;
  let renderedLocale = getLocale();
  let lastLoaded = false;
  const readingPositions = new WeakMap<Conversation, ReadingAnchor>();
  const bottomTolerance = 12;
  /** Scrolling down to a bottom that keeps moving away while text streams in still counts as reaching it;
   * one table row or a few code lines can already be taller than the smallest allowance. */
  const returnTolerance = () => Math.max(48, latestStreaming ? scroller.clientHeight * 0.2 : 0);
  const reading = createReadingHold(scroller);
  let previousTop = 0;
  let userNearBottom = true;
  /** New messages that arrived while the user was reading older parts of the chat. */
  const unseenNewIds = new Set<string>();
  /** Existing messages whose latest text changed while the user was scrolled away. */
  const unseenUpdatedIds = new Set<string>();
  let latestMessageId: string | undefined;
  let latestMessageText: string | undefined;
  let latestStreaming = false;

  /** Message row element -> message id, so a reading position survives estimated row heights. */
  const idOfRow = new WeakMap<Element, string>();
  /** Scroll offset left by our own write; its scroll event is not the reader moving. */
  let programmaticTop: number | null = null;
  /** Restored reading position still being held while estimated row heights settle. */
  let pendingAnchor: ReadingAnchor | null = null;

  /** Position without the elastic overscroll of macOS, whose bounce back is not the reader moving up. */
  const settledTop = () => Math.min(scroller.scrollTop, Math.max(0, scroller.scrollHeight - scroller.clientHeight));

  /** Write scrollTop and remember the (clamped) result so the echoing scroll event can be recognised. */
  function setTop(value: number) {
    scroller.scrollTop = value;
    programmaticTop = scroller.scrollTop;
    previousTop = settledTop();
    reader.measure();
  }
  const reader = createReaderScroll(scroller);
  const chase = createScrollChase(scroller, setTop);
  const room = createScrollRoom(inner);

  /** First message row still visible at the top, with how far the viewport has moved into it. */
  function readingAnchor(): ReadingAnchor {
    const rows = inner.children;
    const viewTop = scroller.getBoundingClientRect().top;
    let low = 0;
    let high = rows.length - 1;
    let found = -1;
    while (low <= high) {
      const mid = (low + high) >> 1;
      if (rows[mid].getBoundingClientRect().bottom > viewTop) {
        found = mid;
        high = mid - 1;
      } else low = mid + 1;
    }
    const id = found >= 0 ? idOfRow.get(rows[found]) : undefined;
    if (id === undefined) return { top: scroller.scrollTop };
    return { id, offset: viewTop - rows[found].getBoundingClientRect().top, top: scroller.scrollTop };
  }

  /** Put the saved anchor back at the top of the viewport; falls back to the raw offset. */
  function restoreAnchor(anchor: ReadingAnchor) {
    setTop(anchor.top);
    const row = anchor.id === undefined ? undefined : renderedNodes.get(anchor.id)?.el;
    if (!row?.isConnected) return;
    // Give the rows about to be painted their real height now instead of one frame later.
    for (let next: HTMLElement | null = row, left = ANCHOR_ROWS; next?.style && left; next = next.nextElementSibling as HTMLElement | null, left -= 1) {
      next.style.contentVisibility = 'visible';
    }
    // Rows were rebuilt with estimated heights, so move by whatever the anchor row drifted.
    const drift = row.getBoundingClientRect().top - scroller.getBoundingClientRect().top + (anchor.offset ?? 0);
    if (drift) setTop(scroller.scrollTop + drift);
  }

  const distanceFromBottom = () => scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight;

  function clearUnseen() {
    unseenNewIds.clear();
    unseenUpdatedIds.clear();
  }

  /** Drop the remembered reading position of the conversation on screen, if any. */
  function forgetReadingPosition() {
    if (lastConversation) readingPositions.delete(lastConversation);
  }

  function syncJumpButton() {
    const count = unseenNewIds.size + unseenUpdatedIds.size;
    const hasUnseen = count > 0;
    const hidden = userNearBottom && !hasUnseen;
    if (jump.hidden !== hidden) jump.hidden = hidden;
    const parts: string[] = [];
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
  function trackPosition(tolerance = bottomTolerance) {
    if (!scroller.clientHeight) return;
    userNearBottom = distanceFromBottom() <= tolerance;
    if (userNearBottom) clearUnseen();
    if (lastLoaded && lastConversation) {
      if (userNearBottom) readingPositions.delete(lastConversation);
      else readingPositions.set(lastConversation, readingAnchor());
    }
    syncJumpButton();
  }

  scroller.addEventListener('scroll', () => {
    // Scrolling we did ourselves (follow-bottom, restore, jump animation) must not read as the reader leaving the bottom.
    const own = programmaticTop !== null && Math.abs(scroller.scrollTop - programmaticTop) < 1;
    programmaticTop = null;
    if (own) {
      if (userNearBottom) clearUnseen();
      syncJumpButton();
    } else {
      pendingAnchor = null;
      const movedUp = scroller.scrollTop < previousTop;
      // While following, only the reader moving up leaves the bottom. Content that shrinks or shifts
      // moves the view too, and by now more text may have pushed the bottom away again.
      const following = shouldFollowBottom() && ((!movedUp && chase.active()) || reader.movedByLayout());
      if (!following) trackPosition(movedUp ? bottomTolerance : returnTolerance());
      if (userNearBottom && !movedUp) reading.release();
    }
    previousTop = settledTop();
    reader.measure();
  }, { passive: true });

  function shouldFollowBottom() {
    return userNearBottom && !reading.active();
  }

  /** @param force Go there even from far above. @param glide Follow new content smoothly. */
  function scrollToBottom(force = false, glide = false) {
    if (force || shouldFollowBottom()) {
      if (glide) chase.start();
      else {
        chase.stop();
        setTop(scroller.scrollHeight);
      }
      userNearBottom = true;
      forgetReadingPosition();
      clearUnseen();
      syncJumpButton();
    } else {
      chase.stop();
      trackPosition();
    }
  }

  let jumpFrame: number | undefined;
  function cancelJump() {
    if (jumpFrame !== undefined) cancelAnimationFrame(jumpFrame);
    jumpFrame = undefined;
    jump.classList.remove('is-jumping');
  }

  for (const event of ['wheel', 'touchstart', 'pointerdown', 'keydown']) {
    scroller.addEventListener(event, () => {
      pendingAnchor = null;
      cancelJump();
    }, { passive: true });
  }

  jump.addEventListener('click', () => {
    cancelJump();
    chase.stop();
    scroller.focus({ preventScroll: true });
    if (!motionAllowed()) {
      scrollToBottom(true);
      return;
    }
    jump.classList.add('is-jumping');
    const start = scroller.scrollTop;
    const duration = Math.min(540, 200 + Math.max(0, distanceFromBottom()) / 10);
    let startedAt: number | undefined;
    // Recalculate the destination as streamed text and images change the height.
    function advance(now: number) {
      startedAt ??= now;
      const progress = Math.min(1, (now - startedAt) / duration);
      if (progress === 1) {
        cancelJump();
        scrollToBottom(true);
        return;
      }
      const end = scroller.scrollHeight - scroller.clientHeight;
      const eased = progress < 0.5 ? 4 * progress ** 3 : 1 - 4 * (1 - progress) ** 3;
      setTop(start + (end - start) * eased);
      jumpFrame = requestAnimationFrame(advance);
    }
    jumpFrame = requestAnimationFrame(advance);
  });

  // Content can grow after rendering, for example when an image finishes loading.
  const observesLayout = typeof ResizeObserver === 'function';
  if (observesLayout) {
    let paneHeight = 0;
    const layout = new ResizeObserver(() => {
      // The composer resizing the pane keeps the text glued to its edge; new content glides in.
      const paneResized = scroller.clientHeight !== paneHeight;
      paneHeight = scroller.clientHeight;
      // The scroll event for a move made by this layout is still to come; it is not the reader's.
      if (reader.movedByLayout()) previousTop = Math.min(previousTop, scroller.scrollTop);
      reader.measure();
      if (latestStreaming && shouldFollowBottom()) room.settle();
      if (pendingAnchor) restoreAnchor(pendingAnchor);
      else scrollToBottom(false, chase.active() || (!paneResized && jumpFrame === undefined));
    });
    layout.observe(scroller);
    layout.observe(inner);
  }

  /** Update rows; while an answer streams at the bottom, brief losses of height do not move the view. */
  function changeContent(latest: ChatMessage | undefined, change: () => void) {
    const wasStreaming = latestStreaming;
    latestStreaming = latest?.status === 'streaming';
    if ((latestStreaming || wasStreaming) && shouldFollowBottom()) room.keep(change);
    else change();
    if (!latestStreaming) room.release();
  }

  function clearRenderedNodes() {
    for (const record of renderedNodes.values()) record.cleanup?.();
    renderedNodes.clear();
  }

  /**
   * Build the 3-line loading skeleton shown while conversation history loads.
   */
  function buildSkeleton(): HTMLDivElement {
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
   */
  function render(conv: Conversation) {
    const localeChanged = renderedLocale !== getLocale();
    renderedLocale = getLocale();
    if (localeChanged) {
      scroller.setAttribute('aria-label', t('chat.ui.21'));
    }
    const switchedConv = localeChanged || conv !== lastConversation;
    const historyBecameReady = conv.loaded && !lastLoaded;
    lastLoaded = conv.loaded;
    if (switchedConv || !conv.loaded) {
      cancelJump();
      chase.stop();
    }
    if (switchedConv) {
      clearUnseen();
      lastConversation = conv;
      pendingAnchor = null;
      userNearBottom = true;
      clearRenderedNodes();
      inner.replaceChildren();
      latestStreaming = false;
      room.release(true);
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
    const arriving = latest !== undefined && latest.id !== latestMessageId && !renderedNodes.has(latest.id);
    const latestChanged = latest !== undefined && (latest.id === latestMessageId
      ? latest.text !== latestMessageText : !renderedNodes.has(latest.id));
    if (latest && !switchedConv && !historyBecameReady && latestChanged && !shouldFollowBottom()) {
      if (arriving) unseenNewIds.add(latest.id);
      else if (!unseenNewIds.has(latest.id)) unseenUpdatedIds.add(latest.id);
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

    changeContent(latest, () => conv.messages.forEach((message, index) => {
      let record = renderedNodes.get(message.id);
      if (record) {
        record.update(message);
      } else {
        record = createMessageNode(message, handlers);
        renderedNodes.set(message.id, record);
        idOfRow.set(record.el, message.id);
      }
      const current = inner.children[index] ?? null;
      if (current !== record.el) inner.insertBefore(record.el, current);
    }));

    const entering = switchedConv || historyBecameReady;
    const saved = entering ? readingPositions.get(conv) : undefined;
    if (saved !== undefined) {
      restoreAnchor(saved);
      userNearBottom = distanceFromBottom() <= bottomTolerance;
      trackPosition();
      // Rows above the anchor settle from their estimated height as they paint; keep the anchor
      // in place until the reader moves.
      pendingAnchor = userNearBottom ? null : saved;
    } else {
      scrollToBottom(entering, !entering);
    }
  }

  function updateMessage(message: ChatMessage) {
    const record = renderedNodes.get(message.id);
    if (!record) return;
    if (message.id === latestMessageId && message.text !== latestMessageText) {
      latestMessageText = message.text;
      if (!shouldFollowBottom() && !unseenNewIds.has(message.id)) unseenUpdatedIds.add(message.id);
    }
    if (message.id === latestMessageId) changeContent(message, () => record.update(message));
    else record.update(message);
    if (observesLayout) {
      if (!userNearBottom || unseenUpdatedIds.size) syncJumpButton();
    } else scrollToBottom();
  }

  /**
   * Scroll to a message, opening its Work Block. With a step id, also scroll to that step row,
   * which is rendered only once the block has been opened.
   */
  function revealMessage(messageId: string, stepId?: string) {
    const record = renderedNodes.get(messageId);
    if (!record) return;
    cancelJump();
    chase.stop();
    reading.start();
    const target = record.revealWork?.(stepId);
    target?.querySelector('summary')?.focus({ preventScroll: true });
    if (target?.dataset.stepId !== undefined) target.scrollIntoView?.({ block: 'center' });
    else record.el.scrollIntoView?.({ block: 'start' });
    trackPosition();
  }

  return { render, updateMessage, scrollToBottom, revealMessage };
}
