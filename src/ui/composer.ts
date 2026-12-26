// Chat composer with working context above the draft and agent controls below it.

import { motionAllowed, motionTiming } from './motion.js';
import { t } from '../core/i18n/index.js';
import { isAgentQuotaExhausted } from '../core/quota.js';
import { PERMISSIONS } from './agents.js';
import { readAttachment } from './attachments.js';
import { openComposerAddMenu } from './composer-add-menu.js';
import { createComposerAttachments } from './composer-attachments.js';
import { createInputHistory } from './composer-history.js';
import { handleComposerShortcut } from './composer-shortcuts.js';
import { createAgentIcon, createIcon } from './icons.js';
import { getEffortLabel, openModelMenu } from './model-menu.js';
import { createPopover } from './popover.js';
import { createSpinner } from './spinner.js';
import { canSendTurn, normalizePermission, selectedModel } from './state.js';
import { formatCwdLabel } from './time.js';

const PERMISSION_META = {
  'read-only': {
    icon: /** @type {const} */ ('lock'),
    descriptionKey: 'composer.permissions.plan_desc',
  },
  ask: {
    icon: /** @type {const} */ ('shield'),
    descriptionKey: 'composer.permissions.ask_claude',
  },
  edit: {
    icon: /** @type {const} */ ('lock-open'),
    descriptionKey: 'composer.permissions.auto_desc',
  },
};

function supportsAsk(conv, state) {
  return conv.activeAgent === 'claude' ||
    (!(conv.activeAgent === 'agy' && conv.remote) && ['desktop', 'bridge'].includes(state?.platformMode));
}

function askDescription(agent) {
  if (agent === 'codex') return t('composer.permissions.ask_codex');
  if (agent === 'agy') return t('composer.permissions.ask_agy');
  return t('composer.permissions.ask_claude');
}

/**
 * Create the composer control center component.
 * @param {HTMLElement} container
 * @param {{
 *   popover?: ReturnType<typeof createPopover>,
 *   onExtensions?: (kind: string) => void,
 *   onSend: (text: string, attachments?: import('./attachments.js').PendingAttachment[]) => boolean | Promise<boolean>,
 *   onStop: () => void,
 *   onSendError?: (error: any) => void,
 *   onAgentChange?: (agent: import('./state.js').AgentId) => void,
 *   onModelChange?: (modelId: string) => void,
 *   onEffortChange?: (effort: import('./state.js').EffortLevel) => void,
 *   onPermissionChange?: (perm: import('./state.js').PermissionPreset | null) => void,
 *   onOpenFolderPicker?: (currentCwd: string) => void,
 *   onPickFiles?: () => boolean,
 *   onSelectProject?: (projectId: string) => void,
 *   onNewProject?: () => void,
 *   onRequestModels?: (agent: import('./state.js').AgentId, options?: {refresh?: boolean}) => void,
 *   getQuota?: () => import('../core/quota.js').QuotaSnapshot | null,
 *   onOpenQuota?: (anchor: HTMLElement) => void,
 * }} handlers
 */
export function createComposer(container, handlers) {
  container.className = 'composer-shell';

  const inner = document.createElement('div');
  inner.className = 'composer-inner';

  const frame = document.createElement('div');
  frame.className = 'composer-frame';

  const card = document.createElement('div');
  card.className = 'composer-card';

  const textarea = document.createElement('textarea');
  textarea.className = 'composer-textarea';
  textarea.rows = 1;
  textarea.placeholder = t('composer.placeholder');
  textarea.setAttribute('aria-label', t('composer.aria.message'));

  let resizeFrame = false;
  /** @type {Animation | undefined} */
  let shrinking;
  // Growth is instant so the caret line is never clipped; a cleared or shortened draft eases down.
  function resizeDraft() {
    const from = textarea.getBoundingClientRect().height;
    shrinking?.cancel();
    shrinking = undefined;
    autoResize();
    if (typeof textarea.animate !== 'function' || !motionAllowed()) return;
    const to = textarea.getBoundingClientRect().height;
    if (!to || from - to < 1) return;
    shrinking = textarea.animate([{ height: `${from}px`, minHeight: 0 }, { height: `${to}px`, minHeight: 0 }],
      motionTiming('--dur-base'));
  }

  function autoResize() {
    // Hold the card height while measuring so the chat pane above never shrinks for a frame;
    // otherwise its scroll position is clamped and the conversation jumps on every keystroke.
    const held = card.offsetHeight;
    if (held) card.style.minHeight = `${held}px`;
    textarea.style.height = 'auto';
    if (textarea.value && textarea.clientWidth) textarea.style.height = `${textarea.scrollHeight}px`;
    if (held) card.style.minHeight = '';
  }

  function scheduleAutoResize() {
    if (resizeFrame) return;
    resizeFrame = true;
    requestAnimationFrame(() => {
      resizeFrame = false;
      resizeDraft();
    });
  }

  let isRunning = false;
  let sendEnabled = false;
  let isReady = false;
  /** @type {WeakSet<import('./state.js').Conversation>} */
  const submitting = new WeakSet();
  /** @type {ReturnType<typeof import('./state.js').createStore>['state'] | null} */
  let lastState = null;
  /** @type {import('./state.js').Conversation | null} */
  let lastConv = null;
  const drafts = new WeakMap();
  const draftAttachments = new WeakMap();
  const draftErrors = new WeakMap();

  const { attachBar, attachError, fileInput, getAttachments, setAttachments, showAttachError } =
    createComposerAttachments(card, frame, () => isReady, handleFiles);

  /** @param {any} value */
  function isAsync(value) {
    return Boolean(value && typeof value.then === 'function');
  }

  /** @param {import('./state.js').Conversation} conv */
  function readDraftFor(conv) {
    if (conv === lastConv) {
      return { text: textarea.value, attachments: [...getAttachments()] };
    }
    return {
      text: drafts.get(conv) ?? '',
      attachments: [...(draftAttachments.get(conv) ?? [])],
    };
  }

  /**
   * Update a chat's draft, rendering it only when that chat is visible.
   * @param {import('./state.js').Conversation} conv
   * @param {string} text
   * @param {import('./attachments.js').PendingAttachment[]} attachments
   * @param {{ focus?: boolean }} [options]
   */
  function writeDraftFor(conv, text, attachments, { focus = false } = {}) {
    drafts.set(conv, text);
    draftAttachments.set(conv, [...attachments]);
    if (conv !== lastConv) return;
    textarea.value = text;
    textarea.dispatchEvent(new Event('draft-change'));
    setAttachments([...attachments]);
    autoResize();
    syncAction();
    if (focus) textarea.focus();
  }

  /**
   * Save or clear the attachment error for a chat, showing it only when visible.
   * @param {import('./state.js').Conversation} conv
   * @param {string} message
   */
  function setDraftError(conv, message) {
    if (message) draftErrors.set(conv, message);
    else draftErrors.delete(conv);
    if (conv === lastConv) showAttachError(message);
  }

  /** @param {FileList | Parameters<typeof readAttachment>[0][] | null | undefined} files */
  async function handleFiles(files, origin = lastConv) {
    if (!origin || !files?.length) return;
    setDraftError(origin, '');
    const attachments = [];
    let error = '';
    for (const file of Array.from(files)) {
      const result = await readAttachment(file);
      if (result.ok) attachments.push(result.attachment);
      else error ||= /** @type {{error: string}} */ (result).error;
    }
    const draft = readDraftFor(origin);
    writeDraftFor(origin, draft.text, [...draft.attachments, ...attachments]);
    if (error) setDraftError(origin, error);
  }

  /**
   * Apply a successful send to its originating chat without touching newer input.
   * @param {import('./state.js').Conversation} origin
   * @param {string} sentText
   * @param {Set<string>} sentAttachmentIds
   */
  function applyAcceptedSend(origin, sentText, sentAttachmentIds) {
    const draft = readDraftFor(origin);
    const nextText = draft.text.trim() === sentText ? '' : draft.text;
    const nextAttachments = draft.attachments.filter(att => !sentAttachmentIds.has(att.id));
    setDraftError(origin, '');
    writeDraftFor(origin, nextText, nextAttachments);
  }

  /**
   * Put a failed send back into its originating chat unless a newer draft exists.
   * @param {import('./state.js').Conversation} origin
   * @param {string} sentText
   * @param {string} message
   */
  function restoreFailedSend(origin, sentText, message) {
    const draft = readDraftFor(origin);
    const restoreText = !draft.text.trim() && Boolean(sentText);
    const nextText = restoreText ? sentText : draft.text;
    writeDraftFor(origin, nextText, draft.attachments, { focus: restoreText && origin === lastConv });
    // A newer draft wins, so tell the user the earlier message was not sent.
    const lost = !restoreText && Boolean(sentText);
    setDraftError(origin, message || (lost ? t('composer.error.lost') : ''));
  }

  /** @param {unknown} error @param {boolean} hadAttachments */
  function sendErrorMessage(error, hadAttachments) {
    if (error instanceof Error && error.message) return error.message;
    return hadAttachments ? t('composer.error.attachment') : t('composer.error.send');
  }

  function submitCurrent() {
    // While the agent works, a new message joins this chat's queue.
    const origin = lastConv;
    if (!sendEnabled || !origin || submitting.has(origin)) return;
    const text = textarea.value.trim();
    if (!text) return;
    inputHistory.record(text);

    const attachments = [...getAttachments()];
    const send = () => attachments.length ? handlers.onSend(text, attachments) : handlers.onSend(text);
    if (!attachments.length) {
      let result;
      try {
        result = send();
      } catch (error) {
        setDraftError(origin, sendErrorMessage(error, false));
        return;
      }
      if (!isAsync(result)) {
        if (!result) return;
        setDraftError(origin, '');
        writeDraftFor(origin, '', []);
        return;
      }
      // Clear immediately; later messages may queue while this one is recorded.
      setDraftError(origin, '');
      writeDraftFor(origin, '', []);
      Promise.resolve(result).then((accepted) => {
        if (!accepted) restoreFailedSend(origin, text, '');
      }).catch((error) => {
        const message = sendErrorMessage(error, false);
        restoreFailedSend(origin, text, message);
        handlers.onSendError?.(message);
      });
      return;
    }

    submitting.add(origin);
    const batch = attachments;
    const sentAttachmentIds = new Set(batch.map(att => att.id));
    let pending;
    try {
      pending = Promise.resolve(send());
    } catch (error) {
      pending = Promise.reject(error);
    }
    pending.then((accepted) => {
      if (accepted) applyAcceptedSend(origin, text, sentAttachmentIds);
      else restoreFailedSend(origin, text, '');
    }).catch((error) => {
      restoreFailedSend(origin, text, sendErrorMessage(error, true));
    }).finally(() => {
      submitting.delete(origin);
    });
  }

  /** Earlier sent texts for ArrowUp/ArrowDown recall. */
  const inputHistory = createInputHistory();

  /**
   * Replace the whole draft with a recalled text and put the caret at its end.
   * @param {string} text
   */
  function showHistoryText(text) {
    textarea.value = text;
    textarea.setSelectionRange(text.length, text.length);
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
  }

  /** @param {KeyboardEvent} event @returns {boolean} whether the arrow key recalled a history entry */
  function handleHistoryArrow(event) {
    if (event.isComposing || event.altKey || event.metaKey || event.ctrlKey || event.shiftKey) return false;
    const { value, selectionStart: start, selectionEnd: end } = textarea;
    if (start !== end) return false;
    if (event.key === 'ArrowUp') {
      // Only on the first line, so ArrowUp still moves the caret inside a multi-line draft.
      if (value.slice(0, start).includes('\n')) return false;
      const text = inputHistory.previous(value);
      if (text === null) return false;
      event.preventDefault();
      showHistoryText(text);
      return true;
    }
    if (event.key === 'ArrowDown') {
      if (!inputHistory.browsing() || value.slice(end).includes('\n')) return false;
      const text = inputHistory.next();
      if (text === null) return false;
      event.preventDefault();
      showHistoryText(text);
      return true;
    }
    return false;
  }

  textarea.addEventListener('input', (event) => {
    // Typing edits the recalled text as a new draft; it is no longer a history walk.
    if (event.isTrusted) inputHistory.reset();
    scheduleAutoResize();
    syncAction();
  });
  textarea.addEventListener('keydown', (event) => {
    if (handleHistoryArrow(event)) return;
    if (handleComposerShortcut(textarea, event)) return;
    // Plain Enter sends; ⌘/Ctrl+Enter and Shift+Enter add a line (handled above).
    if (event.key === 'Enter' && !event.shiftKey && !event.metaKey && !event.ctrlKey && !event.isComposing) {
      event.preventDefault();
      if (!event.repeat) submitCurrent();
    }
  });

  const cardBar = document.createElement('div');
  cardBar.className = 'composer-card-bar';

  const barLeft = document.createElement('div');
  barLeft.className = 'composer-card-bar-left';

  const barRight = document.createElement('div');
  barRight.className = 'composer-card-bar-right';

  const addBtn = document.createElement('button');
  addBtn.type = 'button';
  addBtn.className = 'composer-icon-btn composer-add-btn';
  addBtn.setAttribute('aria-label', t('composer.add.aria'));
  addBtn.setAttribute('aria-haspopup', 'menu');
  addBtn.setAttribute('aria-expanded', 'false');
  addBtn.title = t('composer.add.title');
  addBtn.appendChild(createIcon('plus', { size: 17 }));

  const modelPill = document.createElement('button');
  modelPill.type = 'button';
  modelPill.className = 'composer-pill pill-model';
  modelPill.setAttribute('aria-haspopup', 'menu');
  modelPill.setAttribute('aria-expanded', 'false');
  modelPill.setAttribute('aria-label', t('composer.model.aria'));
  const modelIconSlot = document.createElement('span');
  modelIconSlot.className = 'pill-icon-slot';
  const modelNameEl = document.createElement('span');
  modelNameEl.className = 'pill-label';
  const modelEffortEl = document.createElement('span');
  modelEffortEl.className = 'pill-muted';
  const modelQuotaBadge = document.createElement('span');
  modelQuotaBadge.className = 'pill-quota-badge';
  modelQuotaBadge.hidden = true;
  modelPill.append(
    modelIconSlot,
    modelNameEl,
    modelEffortEl,
    modelQuotaBadge,
    createIcon('chevron-down', { size: 13, className: 'pill-chevron' }),
  );

  const permPill = document.createElement('button');
  permPill.type = 'button';
  permPill.className = 'composer-pill pill-permission';
  permPill.setAttribute('aria-haspopup', 'menu');
  permPill.setAttribute('aria-expanded', 'false');
  permPill.setAttribute('aria-label', t('composer.permission.aria'));
  const permIconSlot = document.createElement('span');
  permIconSlot.className = 'pill-icon-slot';
  const permLabelEl = document.createElement('span');
  permLabelEl.className = 'pill-label';
  permPill.append(
    permIconSlot,
    permLabelEl,
    createIcon('chevron-down', { size: 13, className: 'pill-chevron' }),
  );

  const actionBtn = document.createElement('button');
  actionBtn.type = 'button';
  actionBtn.className = 'btn-send';
  actionBtn.setAttribute('aria-label', t('composer.send'));
  actionBtn.title = t('composer.send');
  actionBtn.appendChild(createIcon('arrow-up', { size: 17, strokeWidth: 2 }));
  actionBtn.addEventListener('click', () => {
    if (isRunning && !textarea.value.trim()) handlers.onStop();
    else submitCurrent();
  });

  /** Running chat with an empty box: stop. With text: queue the message. */
  let lastActionMode = '';
  function syncAction() {
    const hasText = Boolean(textarea.value.trim());
    const mode = !isRunning ? 'send' : hasText ? 'queue' : 'stop';
    actionBtn.disabled = mode !== 'stop' && (!sendEnabled || !hasText);
    const label = mode === 'stop' ? t('composer.stop') : mode === 'queue' ? t('composer.queue') : t('composer.send');
    const modeChanged = mode !== lastActionMode;
    if (!modeChanged && actionBtn.getAttribute('aria-label') === label) return;
    lastActionMode = mode;
    actionBtn.className = mode === 'stop' ? 'btn-send is-stop' : 'btn-send';
    actionBtn.setAttribute('aria-label', label);
    actionBtn.title = label;
    if (modeChanged) actionBtn.replaceChildren(mode === 'stop' ? createIcon('square', { size: 18 })
      : createIcon('arrow-up', { size: 17, strokeWidth: 2 }));
  }

  barLeft.append(addBtn, modelPill);
  barRight.append(permPill, actionBtn);
  cardBar.append(barLeft, barRight);
  // Messages queued while the agent works sit on top of the card, right above the next draft.
  const queueSlot = document.createElement('div');
  queueSlot.className = 'composer-queue-slot';
  const dockSlot = document.createElement('div');
  dockSlot.className = 'composer-dock-slot';
  const draftControls = document.createElement('div');
  draftControls.className = 'composer-draft-controls';
  draftControls.append(attachBar, attachError, textarea, cardBar, fileInput);
  frame.appendChild(card);

  const contextBar = document.createElement('div');
  contextBar.className = 'composer-context';

  const folderPill = document.createElement('button');
  folderPill.type = 'button';
  folderPill.className = 'composer-pill pill-folder';
  folderPill.setAttribute('aria-haspopup', 'dialog');
  folderPill.setAttribute('aria-label', t('composer.folder.aria'));
  const folderLabel = document.createElement('span');
  folderLabel.className = 'pill-label';
  folderLabel.textContent = '~';
  folderPill.append(
    createIcon('folder', { size: 14, className: 'pill-icon' }),
    folderLabel,
    createIcon('chevron-down', { size: 13, className: 'pill-chevron' }),
  );

  contextBar.append(folderPill);
  // Two layers: the card is the outer tray holding the context row; the surface is the raised inner card.
  const surface = document.createElement('div');
  surface.className = 'composer-surface';
  surface.append(queueSlot, dockSlot, draftControls);
  card.append(contextBar, surface);
  const startHeader = document.createElement('header');
  startHeader.className = 'composer-start-header';
  startHeader.hidden = true;
  const startTitle = document.createElement('h1');
  startTitle.className = 'composer-start-title';
  startTitle.textContent = t('composer.start.title');
  startHeader.append(startTitle);
  inner.append(startHeader, frame);
  container.replaceChildren(inner);

  // Static texts follow the active language on the next render.
  function applyStaticLabels() {
    textarea.placeholder = t('composer.placeholder');
    textarea.setAttribute('aria-label', t('composer.aria.message'));
    addBtn.setAttribute('aria-label', t('composer.add.aria'));
    addBtn.title = t('composer.add.title');
    modelPill.setAttribute('aria-label', t('composer.model.aria'));
    permPill.setAttribute('aria-label', t('composer.permission.aria'));
    folderPill.setAttribute('aria-label', t('composer.folder.aria'));
    startTitle.textContent = t('composer.start.title');
  }

  // Panel resizing can change text wrapping without a new input event.
  if (typeof ResizeObserver === 'function') {
    let previousWidth = 0;
    const observer = new ResizeObserver(([entry]) => {
      const width = entry.contentRect.width;
      if (width === previousWidth) return;
      previousWidth = width;
      scheduleAutoResize();
    });
    observer.observe(card);
  }

  // Mount the fallback popover after the reset so it stays attached.
  const popover = handlers.popover || createPopover(container);

  // The "+" menu holds Lampirkan file. It opens in both the desktop app and the browser.
  addBtn.addEventListener('click', () => {
    if (isReady && lastState && lastConv) openComposerAddMenu(popover, addBtn, fileInput, lastState, lastConv, handlers);
  });

  folderPill.addEventListener('click', () => {
    if (!isReady || !lastConv) return;
    handlers.onOpenFolderPicker?.(lastConv.cwd || '~');
  });

  /** @type {{ refresh: (state: any, conv: any) => void } | null} */
  let activeModelMenu = null;

  modelPill.addEventListener('click', () => {
    if (!isReady || !lastState || !lastConv) return;
    activeModelMenu = openModelMenu(popover, {
      anchor: modelPill,
      state: lastState,
      conv: lastConv,
      onRequestModels: handlers.onRequestModels,
      getQuota: handlers.getQuota,
      onOpenQuota: handlers.onOpenQuota,
      onSelectModel(agentId, modelId, effort) {
        if (lastConv && agentId !== lastConv.activeAgent) {
          handlers.onAgentChange?.(agentId);
        }
        handlers.onModelChange?.(modelId);
        if (effort) handlers.onEffortChange?.(effort);
      },
    });
  });

  permPill.addEventListener('click', () => {
    if (!isReady || !lastConv) return;
    const currentPerm = lastConv.activePermission;
    popover.openMenu({
      anchor: permPill,
      title: t('composer.permissions.title'),
      align: 'right',
      preferAbove: true,
      className: 'popover-permission',
      items: (/** @type {any[]} */ (PERMISSIONS.filter(perm => perm.id !== 'ask' || supportsAsk(lastConv, lastState)).map((perm) => ({
        label: perm.label,
        description: perm.id === 'ask'
          ? askDescription(lastConv.activeAgent)
          : PERMISSION_META[perm.id] ? t(PERMISSION_META[perm.id].descriptionKey) : '',
        icon: PERMISSION_META[perm.id]?.icon || 'lock',
        role: 'menuitemradio',
        checked: currentPerm === perm.id && Boolean(lastConv.permissionOverride),
        onSelect: () => handlers.onPermissionChange?.(perm.id),
      })))).concat({
        label: t('composer.permissions.from_settings'),
        description: t('composer.permissions.from_settings_desc'),
        icon: 'settings',
        role: 'menuitemradio',
        checked: !lastConv.permissionOverride,
        onSelect: () => handlers.onPermissionChange?.(null),
      }),
    });
  });

  let previousConversation;
  let showChatStart = false;
  /** @type {Animation | undefined} */
  let chatOpening;
  let lastAgentIconKey = '';
  let lastPermIconId = '';
  let lastMenuSignature = '';

  /** @param {DOMRect} from */
  function playChatOpening(from) {
    const to = frame.getBoundingClientRect();
    const x = from.left - to.left;
    const y = from.top - to.top;
    container.classList.add('is-chat-opening');
    chatOpening = frame.animate([
      { transform: `translate(${x}px, ${y}px)` },
      { transform: 'none' },
    ], motionTiming('--dur-opening'));
    chatOpening.onfinish = () => {
      chatOpening = undefined;
      container.classList.remove('is-chat-opening');
    };
  }
  /**
   * Sync composer controls with active conversation and loaded models.
   * @param {ReturnType<typeof import('./state.js').createStore>['state']} state
   * @param {import('./state.js').Conversation} conv
   */
  function render(state, conv) {
    lastState = state;
    lastConv = conv;
    isRunning = conv.running;
    applyStaticLabels();
    const activeMessage = isRunning && conv.messages?.findLast(message => message.role === 'assistant' && message.status === 'streaming');

    const switched = previousConversation !== conv;
    if (switched) {
      chatOpening?.cancel();
      chatOpening = undefined;
      container.classList.remove('is-chat-opening');
      if (previousConversation) {
        drafts.set(previousConversation, textarea.value);
        draftAttachments.set(previousConversation, [...getAttachments()]);
      }
      textarea.value = drafts.get(conv) ?? '';
      textarea.dispatchEvent(new Event('draft-change'));
      setAttachments([...(draftAttachments.get(conv) ?? [])]);
      showAttachError(draftErrors.get(conv) ?? '');
      previousConversation = conv;
      autoResize();
    }

    isReady = conv.loaded && !conv.archived && !state.storageOpening &&
      !['loading', 'unavailable'].includes(state.platformMode);
    sendEnabled = canSendTurn(state, conv);

    // Saving the draft can change its ID before the first queued message appears.
    // An empty draft keeps its centered place while the app is still starting.
    const nextChatStart = conv.loaded && !conv.archived && conv.messages.length === 0 &&
      (!conv.persisted || (!switched && showChatStart));
    if (nextChatStart !== showChatStart) {
      const from = showChatStart && !switched && conv.messages.some(message => message.role === 'user') &&
        typeof frame.animate === 'function' &&
        motionAllowed()
        ? frame.getBoundingClientRect() : null;
      showChatStart = nextChatStart;
      container.classList.toggle('is-chat-start', showChatStart);
      startHeader.hidden = !showChatStart;
      autoResize();
      if (from) {
        // Measure the destination after the message list and turn controls have rendered too.
        queueMicrotask(() => {
          if (previousConversation === conv && !showChatStart) playChatOpening(from);
        });
      }
    }

    textarea.disabled = !isReady;
    addBtn.disabled = !isReady;
    folderPill.disabled = !isReady;
    modelPill.disabled = !isReady;
    permPill.disabled = !isReady;

    const cwd = conv.cwd || '~';
    folderLabel.textContent = formatCwdLabel(cwd);
    folderPill.title = cwd;

    const loading = Boolean(state.loadingModels[conv.activeAgent]);
    const unavailable = Boolean(state.modelErrors[conv.activeAgent]);
    const chosen = selectedModel(state, conv);

    const iconKey = loading ? 'loading' : conv.activeAgent;
    if (lastAgentIconKey !== iconKey) {
      lastAgentIconKey = iconKey;
      modelIconSlot.replaceChildren(
        loading ? createSpinner({ size: 13 }) : createAgentIcon(conv.activeAgent, 15),
      );
    }

    const hasModelError = Boolean(unavailable && !chosen && !loading);
    modelPill.className = hasModelError ? 'composer-pill pill-model is-error' : 'composer-pill pill-model';
    if (chosen) {
      modelNameEl.textContent = chosen.label || chosen.id;
      const effortText = chosen.efforts.length ? getEffortLabel(conv.activeEffort) : '';
      modelEffortEl.textContent = effortText;
      modelEffortEl.hidden = !effortText;
    } else if (loading) {
      modelNameEl.textContent = t('composer.model.loading');
      modelEffortEl.textContent = '';
      modelEffortEl.hidden = true;
    } else if (unavailable) {
      modelNameEl.textContent = t('composer.model.load_failed');
      modelEffortEl.textContent = '';
      modelEffortEl.hidden = true;
    } else {
      modelNameEl.textContent = t('composer.model.choose');
      modelEffortEl.textContent = '';
      modelEffortEl.hidden = true;
    }

    const quotaSnap = handlers.getQuota?.() ?? null;
    const quotaExhausted = isAgentQuotaExhausted(quotaSnap, conv.activeAgent, chosen?.id || conv.activeModel);
    modelQuotaBadge.textContent = quotaExhausted ? t('composer.model.quota_exhausted') : '';
    modelQuotaBadge.hidden = !quotaExhausted;

    const permMeta = PERMISSION_META[conv.activePermission] || PERMISSION_META.edit;
    const permInfo = PERMISSIONS.find((p) => p.id === conv.activePermission) || PERMISSIONS[1];
    const permissionLabel = conv.activePermission === 'ask' && !supportsAsk(conv, state)
      ? t('composer.permissions.limited') : permInfo.label;
    if (lastPermIconId !== conv.activePermission) {
      lastPermIconId = conv.activePermission;
      permIconSlot.replaceChildren(createIcon(permMeta.icon, { size: 14, className: 'pill-icon' }));
    }
    permLabelEl.textContent = permissionLabel;

    const modelLabel = [modelNameEl.textContent, modelEffortEl.textContent, modelQuotaBadge.textContent]
      .filter(Boolean).join(' · ');
    modelPill.title = modelLabel;
    modelPill.setAttribute('aria-label', t('composer.model.aria_named', { model: modelLabel }));
    permPill.title = conv.activePermission === 'ask' ? supportsAsk(conv, state) ? askDescription(conv.activeAgent) : permissionLabel : permInfo.label;
    permPill.setAttribute('aria-label', t('composer.permission.aria_named', { permission: permissionLabel }));
    syncAction();

    if (activeModelMenu && popover.isOpen(modelPill)) {
      const sig = [
        conv.activeAgent,
        conv.activeModel,
        conv.activeEffort,
        JSON.stringify(state.loadingModels),
        JSON.stringify(state.modelErrors),
        state.modelsByAgent.claude.length,
        state.modelsByAgent.codex.length,
        state.modelsByAgent.agy.length,
        quotaSnap?.data?.claude?.updatedAt ?? '',
        quotaSnap?.data?.codex?.updatedAt ?? '',
        quotaSnap?.data?.agy?.updatedAt ?? '',
      ].join('|');
      if (sig !== lastMenuSignature) {
        lastMenuSignature = sig;
        activeModelMenu.refresh(state, conv);
      }
    } else {
      activeModelMenu = null;
      lastMenuSignature = '';
    }
  }

  /**
   * Put an earlier message's text into the composer so it can be revised and sent again.
   * @param {string} text
   */
  function editText(text, { keepDraft = false } = {}) {
    const conv = lastConv;
    if (!conv || !isReady || typeof text !== 'string') return false;
    const { text: typed, attachments } = readDraftFor(conv);
    if (keepDraft && typed.trim()) text = typed.includes(text) ? typed : `${typed.trimEnd()}\n\n${text}`;
    inputHistory.reset();
    writeDraftFor(conv, text, attachments, { focus: true });
    textarea.setSelectionRange(text.length, text.length);
    return true;
  }

  function focusInput() {
    textarea.focus();
  }

  return { render, focusInput, editText, handleFiles, pillSlot: contextBar, queueSlot, dockSlot };
}
