// Chat composer with working context above the draft and agent controls below it.

import { canGrantTurnNetwork } from '../core/turn-network.js';
import { isAgentQuotaExhausted } from '../core/quota.js';
import { PERMISSIONS } from './agents.js';
import { readAttachment } from './attachments.js';
import { openComposerAddMenu } from './composer-add-menu.js';
import { createComposerAttachments } from './composer-attachments.js';
import { createInputHistory } from './composer-history.js';
import { handleComposerShortcut } from './composer-shortcuts.js';
import { createAgentIcon, createIcon } from './icons.js';
import { getEffortLabel, openModelMenu } from './model-menu.js';
import { createNetworkPermissionForm } from './network-permission-form.js';
import { createPopover } from './popover.js';
import { createSpinner } from './spinner.js';
import { canSendTurn, normalizePermission, selectedModel } from './state.js';
import { formatCwdLabel } from './time.js';

const PERMISSION_META = {
  'read-only': {
    icon: /** @type {const} */ ('lock'),
    description: 'Plan: agen hanya membaca file dan tidak mengubahnya',
  },
  ask: {
    icon: /** @type {const} */ ('shield'),
    description: 'Claude meminta izin untuk tindakan yang memerlukan persetujuan',
  },
  edit: {
    icon: /** @type {const} */ ('lock-open'),
    description: 'Auto: agen bebas membaca, mengedit, dan menjalankan perintah, termasuk di luar folder kerja',
  },
};

function askDescription(agent) {
  if (agent === 'codex') return 'Codex memakai sandbox folder kerja tanpa meminta persetujuan per tindakan';
  if (agent === 'agy') return 'Antigravity mengizinkan edit dan perintah yang terdaftar tanpa meminta persetujuan per tindakan';
  return PERMISSION_META.ask.description;
}

/**
 * Create the composer control center component.
 * @param {HTMLElement} container
 * @param {{
 *   popover?: ReturnType<typeof createPopover>,
 *   onSend: (text: string, attachments?: import('./attachments.js').PendingAttachment[], options?: {networkAccess: boolean}) => boolean | Promise<boolean>,
 *   onBackground?: () => void,
 *   onStop: () => void,
 *   onAgentChange?: (agent: import('./state.js').AgentId) => void,
 *   onModelChange?: (modelId: string) => void,
 *   onEffortChange?: (effort: import('./state.js').EffortLevel) => void,
 *   onPermissionChange?: (perm: import('./state.js').PermissionPreset | null) => void,
 *   onOpenFolderPicker?: (currentCwd: string) => void,
 *   onPickFiles?: () => boolean,
 *   onSelectProject?: (projectId: string) => void,
 *   onNewProject?: () => void,
 *   onRequestModels?: (agent: import('./state.js').AgentId) => void,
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
  textarea.placeholder = 'Write a message for the agent…';
  textarea.setAttribute('aria-label', 'Message for the agent');

  let resizeFrame = false;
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
      autoResize();
    });
  }

  let isRunning = false;
  let sendEnabled = false;
  let isReady = false;
  /** @type {WeakSet<import('./state.js').Conversation>} */
  const submitting = new WeakSet();
  /** @type {ReturnType<import('./state.js').createStore>['state'] | null} */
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

  /** @param {Conversation} conv */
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
      else error ||= result.error;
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
    setDraftError(origin, message || (lost ? 'message not sent previously' : ''));
  }

  /** @param {unknown} error @param {boolean} hadAttachments */
  function sendErrorMessage(error, hadAttachments) {
    if (error instanceof Error && error.message) return error.message;
    return hadAttachments ? 'Failed to prepare attachment.' : 'Failed to send message.';
  }

  function submitCurrent() {
    // While the agent works, a new message joins this chat's queue.
    const origin = lastConv;
    if (!sendEnabled || !origin || submitting.has(origin)) return;
    const text = textarea.value.trim();
    if (!text) return;
    inputHistory.record(text);

    const attachments = [...getAttachments()];
    const grantNetwork = networkApproved && !networkPill.hidden;
    setNetworkApproval(false);
    if (popover.isOpen(networkPill)) popover.close();
    const send = () => grantNetwork
      ? handlers.onSend(text, attachments, { networkAccess: true })
      : attachments.length ? handlers.onSend(text, attachments) : handlers.onSend(text);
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
    if (event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey &&
        event.key.toLowerCase() === 'b' && !backgroundBtn.hidden) {
      event.preventDefault();
      handlers.onBackground?.();
      return;
    }
    if (handleHistoryArrow(event)) return;
    if (handleComposerShortcut(textarea, event)) return;
    // Plain Enter sends; ⌘/Ctrl+Enter and Shift+Enter add a line (handled above).
    if (event.key === 'Enter' && !event.shiftKey && !event.metaKey && !event.ctrlKey && !event.isComposing) {
      event.preventDefault();
      submitCurrent();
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
  addBtn.setAttribute('aria-label', 'Tambah lampiran, folder, atau proyek');
  addBtn.setAttribute('aria-haspopup', 'menu');
  addBtn.setAttribute('aria-expanded', 'false');
  addBtn.title = 'Lampirkan file, pilih folder, atau proyek';
  addBtn.appendChild(createIcon('plus', { size: 17 }));

  const modelPill = document.createElement('button');
  modelPill.type = 'button';
  modelPill.className = 'composer-pill pill-model';
  modelPill.setAttribute('aria-haspopup', 'menu');
  modelPill.setAttribute('aria-expanded', 'false');
  modelPill.setAttribute('aria-label', 'Pilih model dan reasoning');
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
  permPill.setAttribute('aria-label', 'Preset izin');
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
  actionBtn.setAttribute('aria-label', 'Send');
  actionBtn.title = 'Send';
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
    if (mode === lastActionMode) return;
    lastActionMode = mode;
    const label = mode === 'stop' ? 'Hentikan' : mode === 'queue' ? 'Antrekan pesan' : 'Send';
    actionBtn.className = mode === 'stop' ? 'btn-send is-stop' : 'btn-send';
    actionBtn.setAttribute('aria-label', label);
    actionBtn.title = label;
    actionBtn.replaceChildren(mode === 'stop' ? createIcon('square', { size: 18 })
      : createIcon('arrow-up', { size: 17, strokeWidth: 2 }));
  }

  barLeft.append(addBtn, modelPill);
  const backgroundBtn = document.createElement('button');
  backgroundBtn.type = 'button';
  backgroundBtn.className = 'composer-queue-link';
  backgroundBtn.textContent = 'Jalankan di latar belakang';
  backgroundBtn.title = 'Jalankan giliran ini di latar belakang (Ctrl+B)';
  backgroundBtn.hidden = true;
  backgroundBtn.addEventListener('click', () => handlers.onBackground?.());
  barRight.append(permPill, backgroundBtn, actionBtn);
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
  folderPill.setAttribute('aria-label', 'Workspace folder');
  const folderLabel = document.createElement('span');
  folderLabel.className = 'pill-label';
  folderLabel.textContent = '~';
  folderPill.append(
    createIcon('folder', { size: 14, className: 'pill-icon' }),
    folderLabel,
    createIcon('chevron-down', { size: 13, className: 'pill-chevron' }),
  );

  const networkPill = document.createElement('button');
  networkPill.type = 'button';
  networkPill.className = 'composer-pill pill-network';
  networkPill.hidden = true;
  networkPill.setAttribute('aria-haspopup', 'dialog');
  const networkLabel = document.createElement('span');
  networkLabel.className = 'pill-label';
  networkPill.append(createIcon('globe', { size: 14, className: 'pill-icon' }), networkLabel);
  let networkApproved = false;
  let lastNetworkScope = '';
  setNetworkApproval(false);

  function setNetworkApproval(approved) {
    networkApproved = approved;
    networkLabel.textContent = approved ? 'Jaringan diizinkan' : 'Izin jaringan';
    networkPill.dataset.approved = String(approved);
  }

  contextBar.append(folderPill, networkPill);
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
  startTitle.textContent = 'What do you want to do?';
  startHeader.append(startTitle);
  inner.append(startHeader, frame);
  container.replaceChildren(inner);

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

  networkPill.addEventListener('click', () => {
    if (networkPill.hidden) return;
    const { form } = createNetworkPermissionForm({
      detail: networkApproved
        ? 'Akses jaringan sudah disetujui untuk pesan berikutnya.'
        : 'Izinkan agen memakai jaringan untuk pesan berikutnya. Preset Plan atau Auto tetap berlaku.',
      confirmLabel: networkApproved ? 'Cabut izin' : 'Izinkan untuk giliran ini',
      onConfirm() {
        setNetworkApproval(!networkApproved);
        popover.close(true);
      },
      onCancel: () => popover.close(true),
    });
    popover.openCustom({
      anchor: networkPill, content: form, role: 'dialog', label: 'Izin jaringan',
      className: 'popover-network-permission', focusSelector: '.network-permission-cancel',
    });
  });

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
      title: 'Agent permissions',
      align: 'right',
      preferAbove: true,
      className: 'popover-permission',
      items: PERMISSIONS.filter(perm => perm.id !== 'ask' || lastConv.activeAgent === 'claude').map((perm) => ({
        label: perm.label,
        description: perm.id === 'ask' ? askDescription(lastConv.activeAgent) : PERMISSION_META[perm.id]?.description || '',
        icon: PERMISSION_META[perm.id]?.icon || 'lock',
        role: 'menuitemradio',
        checked: currentPerm === perm.id && Boolean(lastConv.permissionOverride),
        onSelect: () => handlers.onPermissionChange?.(perm.id),
      })).concat({
        label: 'From settings',
        description: 'Follow default project or global permissions',
        icon: 'settings',
        role: 'menuitemradio',
        checked: !lastConv.permissionOverride,
        onSelect: () => handlers.onPermissionChange?.(null),
      }),
    });
  });

  let previousConversation;
  let showChatStart = false;
  let lastAgentIconKey = '';
  let lastPermIconId = '';
  let lastMenuSignature = '';
  /**
   * Sync composer controls with active conversation and loaded models.
   * @param {ReturnType<import('./state.js').createStore>['state']} state
   * @param {import('./state.js').Conversation} conv
   */
  function render(state, conv) {
    lastState = state;
    lastConv = conv;
    isRunning = conv.running;
    const activeMessage = isRunning && conv.messages?.findLast(message => message.role === 'assistant' && message.status === 'streaming');
    backgroundBtn.hidden = !handlers.onBackground || !activeMessage || Boolean(activeMessage.backgroundTurn);

    const switched = previousConversation !== conv;
    if (switched) {
      if (previousConversation) {
        drafts.set(previousConversation, textarea.value);
        draftAttachments.set(previousConversation, [...getAttachments()]);
      }
      textarea.value = drafts.get(conv) ?? '';
      setAttachments([...(draftAttachments.get(conv) ?? [])]);
      showAttachError(draftErrors.get(conv) ?? '');
      previousConversation = conv;
      autoResize();
    }

    isReady = conv.loaded && !conv.archived && !state.storageOpening &&
      !['loading', 'unavailable'].includes(state.platformMode);
    sendEnabled = canSendTurn(state, conv);
    const networkScope = JSON.stringify([conv.activeAgent, conv.activePermission, conv.remote, conv.worktree?.path, conv.cwd]);
    networkPill.hidden = !isReady || !canGrantTurnNetwork({
      agent: conv.activeAgent, permission: conv.activePermission, remote: conv.activeAgent === 'agy' && Boolean(conv.remote),
      protectWrites: Boolean(conv.worktree && conv.cwd === conv.worktree.path),
    });
    if (switched || lastNetworkScope !== networkScope || networkPill.hidden) {
      setNetworkApproval(false);
      if (popover.isOpen(networkPill)) popover.close();
    }
    lastNetworkScope = networkScope;

    // Saving the draft can change its ID before the first queued message appears.
    const nextChatStart = isReady && conv.messages.length === 0 &&
      (!conv.persisted || (!switched && showChatStart));
    if (nextChatStart !== showChatStart) {
      showChatStart = nextChatStart;
      container.classList.toggle('is-chat-start', showChatStart);
      startHeader.hidden = !showChatStart;
      autoResize();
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
      modelNameEl.textContent = 'Memuat model…';
      modelEffortEl.textContent = '';
      modelEffortEl.hidden = true;
    } else if (unavailable) {
      modelNameEl.textContent = 'Gagal memuat model';
      modelEffortEl.textContent = '';
      modelEffortEl.hidden = true;
    } else {
      modelNameEl.textContent = 'Pilih model';
      modelEffortEl.textContent = '';
      modelEffortEl.hidden = true;
    }

    const quotaSnap = handlers.getQuota?.() ?? null;
    const quotaExhausted = isAgentQuotaExhausted(quotaSnap, conv.activeAgent, chosen?.id || conv.activeModel);
    modelQuotaBadge.textContent = quotaExhausted ? 'Kuota habis' : '';
    modelQuotaBadge.hidden = !quotaExhausted;

    const permMeta = PERMISSION_META[conv.activePermission] || PERMISSION_META.edit;
    const permInfo = PERMISSIONS.find((p) => p.id === conv.activePermission) || PERMISSIONS[1];
    // A saved Tanya preset still uses the adapter's restricted behavior when switching agents.
    const permissionLabel = conv.activePermission === 'ask' && conv.activeAgent !== 'claude'
      ? 'Terbatas' : permInfo.label;
    if (lastPermIconId !== conv.activePermission) {
      lastPermIconId = conv.activePermission;
      permIconSlot.replaceChildren(createIcon(permMeta.icon, { size: 14, className: 'pill-icon' }));
    }
    permLabelEl.textContent = permissionLabel;

    const modelLabel = [modelNameEl.textContent, modelEffortEl.textContent, modelQuotaBadge.textContent]
      .filter(Boolean).join(' · ');
    modelPill.title = modelLabel;
    modelPill.setAttribute('aria-label', `Pilih model dan reasoning: ${modelLabel}`);
    permPill.title = conv.activePermission === 'ask' ? askDescription(conv.activeAgent) : permInfo.label;
    permPill.setAttribute('aria-label', `Izin agen: ${permissionLabel}`);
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

  function focusInput() {
    textarea.focus();
  }

  return { render, focusInput, handleFiles, pillSlot: contextBar, queueSlot, dockSlot };
}
