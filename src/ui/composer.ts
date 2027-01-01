import { isFreeChat } from './free-chat.js';
import { createUiButton, createUiTextarea } from './primitives.js';
// Chat composer with working context above the draft and agent controls below it.

import { motionAllowed, motionTiming } from './motion.js';
import { t } from '../core/i18n/index.js';
import { isAgentQuotaExhausted } from '../core/quota.js';
import { readAttachment } from './attachments.js';
import type { AttachmentFileLike, PendingAttachment } from './attachments.js';
import type { QuotaSnapshot } from '../core/quota.js';
import { openComposerAddMenu } from './composer-add-menu.js';
import { createComposerAttachments } from './composer-attachments.js';
import { createInputHistory } from './composer-history.js';
import { handleComposerShortcut } from './composer-shortcuts.js';
import { createAgentIcon, createIcon } from './icons.js';
import { getEffortLabel, openModelMenu } from './model-menu.js';
import { describePermission, openPermissionMenu } from './permission-menu.js';
import { createPopover } from './popover.js';
import { createSpinner } from './spinner.js';
import { canSendTurn, normalizePermission, selectedModel } from './state.js';
import type { AgentId, AppState, Conversation, EffortLevel, PermissionPreset } from './state.js';
import type { ModelMenuRecord } from './model-menu.js';
import { evaluateScopeSupport, formatScopePillLabel, resolveFolderScope } from '../core/folder-scope.js';
import { formatCwdLabel } from './time.js';
import type { IssueSummary } from '../core/issues.js';
import { githubRepo } from '../core/github-links.js';
import { draftIssue, issueReferenceText, type DraftIssue } from './issue-chat.js';

/** Callbacks and lookups the composer uses. Only `onSend` and `onStop` are required. */
export interface ComposerHandlers {
  popover?: ReturnType<typeof createPopover>;
  onExtensions?: (kind: string) => void;
  onSend: (text: string, attachments?: PendingAttachment[]) => boolean | Promise<boolean>;
  onStop: () => void;
  onSendError?: (error: unknown) => void;
  onAgentChange?: (agent: AgentId) => void;
  onModelChange?: (modelId: string) => void;
  onEffortChange?: (effort: EffortLevel) => void;
  onPermissionChange?: (perm: PermissionPreset | null) => void;
  onOpenFolderPicker?: (currentCwd: string) => void;
  onOpenFolderScope?: (anchor: HTMLElement) => void;
  onPickFiles?: () => boolean;
  onPickIssue?: () => void;
  onSelectProject?: (projectId: string) => void;
  onNewProject?: () => void;
  onRequestModels?: (agent: AgentId, options?: { refresh?: boolean }) => void;
  getQuota?: () => QuotaSnapshot | null;
  onOpenQuota?: (anchor: HTMLElement) => void;
}

/** Create the composer control center component. */
export function createComposer(container: HTMLElement, handlers: ComposerHandlers) {
  container.className = 'composer-shell';

  const inner = document.createElement('div');
  inner.className = 'composer-inner';

  const frame = document.createElement('div');
  frame.className = 'composer-frame';

  const card = document.createElement('div');
  card.className = 'composer-card';

  const textarea = createUiTextarea('composer-textarea ui-field-embedded');
  textarea.rows = 1;
  textarea.placeholder = t('composer.placeholder');
  textarea.setAttribute('aria-label', t('composer.aria.message'));

  let resizeFrame = false;
  let shrinking: Animation | undefined;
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
  const submitting = new WeakSet<Conversation>();
  let lastState: AppState | null = null;
  let lastConv: Conversation | null = null;
  const drafts = new WeakMap<Conversation, string>();
  const issueDrafts = new WeakMap<Conversation, DraftIssue[]>();
  const issueBar = document.createElement('div');
  issueBar.className = 'composer-issue-refs';
  let issueTrigger: { conv: Conversation; text: string; position: number } | null = null;

  function renderIssues() {
    const conv = lastConv;
    const issues = (conv && issueDrafts.get(conv)) || [];
    issueBar.hidden = !issues.length;
    issueBar.replaceChildren(...issues.map(issue => {
      const chip = document.createElement('span');
      chip.className = 'composer-issue-ref';
      const link = document.createElement('a');
      link.href = issue.url;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      link.textContent = `${githubRepo(issue)}#${issue.number} · ${issue.title}`;
      const remove = createUiButton({ variant: 'custom', className: 'composer-icon-btn composer-issue-remove' });
      remove.setAttribute('aria-label', t('panel.issues.remove'));
      remove.append(createIcon('x', { size: 12 }));
      remove.addEventListener('click', () => {
        if (conv !== lastConv || !conv) return;
        issueDrafts.set(conv, (issueDrafts.get(conv) ?? []).filter(item => item !== issue));
        renderIssues();
        syncAction();
        textarea.focus();
      });
      chip.append(link, remove);
      return chip;
    }));
  }
  const draftAttachments = new WeakMap<Conversation, PendingAttachment[]>();
  const draftErrors = new WeakMap<Conversation, string>();

  const { attachBar, attachError, fileInput, getAttachments, setAttachments, showAttachError } =
    createComposerAttachments(card, frame, () => isReady, handleFiles);

  function isAsync(value: unknown) {
    return Boolean(value && typeof (value as { then?: unknown }).then === 'function');
  }

  function readDraftFor(conv: Conversation) {
    if (conv === lastConv) {
      return { text: textarea.value, attachments: [...getAttachments()] };
    }
    return {
      text: drafts.get(conv) ?? '',
      attachments: [...(draftAttachments.get(conv) ?? [])],
    };
  }

  /** Update a chat's draft, rendering it only when that chat is visible. */
  function writeDraftFor(conv: Conversation, text: string, attachments: PendingAttachment[], { focus = false }: { focus?: boolean } = {}) {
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

  /** Save or clear the attachment error for a chat, showing it only when visible. */
  function setDraftError(conv: Conversation, message: string) {
    if (message) draftErrors.set(conv, message);
    else draftErrors.delete(conv);
    if (conv === lastConv) showAttachError(message);
  }

  async function handleFiles(files: ArrayLike<AttachmentFileLike> | null | undefined, origin: Conversation | null = lastConv) {
    if (!origin || !files?.length) return;
    setDraftError(origin, '');
    const attachments: PendingAttachment[] = [];
    let error = '';
    for (const file of Array.from(files)) {
      const result = await readAttachment(file);
      if (result.ok === true) attachments.push(result.attachment);
      else error ||= result.error;
    }
    const draft = readDraftFor(origin);
    writeDraftFor(origin, draft.text, [...draft.attachments, ...attachments]);
    if (error) setDraftError(origin, error);
  }

  /** Apply a successful send to its originating chat without touching newer input. */
  function applyAcceptedSend(origin: Conversation, sentText: string, sentAttachmentIds: Set<string>) {
    const draft = readDraftFor(origin);
    const nextText = draft.text.trim() === sentText ? '' : draft.text;
    const nextAttachments = draft.attachments.filter(att => !sentAttachmentIds.has(att.id));
    setDraftError(origin, '');
    writeDraftFor(origin, nextText, nextAttachments);
  }

  /** Put a failed send back into its originating chat unless a newer draft exists. */
  function restoreFailedSend(origin: Conversation, sentText: string, message: string) {
    const draft = readDraftFor(origin);
    const restoreText = !draft.text.trim() && Boolean(sentText);
    const nextText = restoreText ? sentText : draft.text;
    writeDraftFor(origin, nextText, draft.attachments, { focus: restoreText && origin === lastConv });
    // A newer draft wins, so tell the user the earlier message was not sent.
    const lost = !restoreText && Boolean(sentText);
    setDraftError(origin, message || (lost ? t('composer.error.lost') : ''));
  }

  function sendErrorMessage(error: unknown, hadAttachments: boolean) {
    if (error instanceof Error && error.message) return error.message;
    return hadAttachments ? t('composer.error.attachment') : t('composer.error.send');
  }

  function submitCurrent() {
    // While the agent works, a new message joins this chat's queue.
    const origin = lastConv;
    if (!sendEnabled || !origin || submitting.has(origin)) return;
    const text = textarea.value.trim();
    const issues = issueDrafts.get(origin) ?? [];
    if (!text && !issues.length) return;
    if (text) inputHistory.record(text);

    const attachments = [...getAttachments()];
    const outgoing = issueReferenceText(text, issues);
    const send = () => attachments.length ? handlers.onSend(outgoing, attachments) : handlers.onSend(outgoing);
    if (!attachments.length && !issues.length) {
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
      if (accepted) {
        issueDrafts.set(origin, (issueDrafts.get(origin) ?? []).filter(issue => !issues.includes(issue)));
        if (origin === lastConv) renderIssues();
        applyAcceptedSend(origin, text, sentAttachmentIds);
      }
      else restoreFailedSend(origin, text, '');
    }).catch((error) => {
      restoreFailedSend(origin, text, sendErrorMessage(error, true));
    }).finally(() => {
      submitting.delete(origin);
    });
  }

  /** Earlier sent texts for ArrowUp/ArrowDown recall. */
  const inputHistory = createInputHistory();

  /** Replace the whole draft with a recalled text and put the caret at its end. */
  function showHistoryText(text: string) {
    textarea.value = text;
    textarea.setSelectionRange(text.length, text.length);
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
  }

  /** Returns whether the arrow key recalled a history entry. */
  function handleHistoryArrow(event: KeyboardEvent): boolean {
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
    issueTrigger = null;
    if (!lastConv || !handlers.onPickIssue || (event as InputEvent).data !== '#' || (event as InputEvent).isComposing) return;
    const position = textarea.selectionStart - 1;
    if (position > 0 && !/\s/.test(textarea.value[position - 1])) return;
    issueTrigger = { conv: lastConv, text: textarea.value, position };
    handlers.onPickIssue();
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

  const addBtn = createUiButton({ variant: 'custom', className: 'composer-icon-btn composer-add-btn' });
  addBtn.setAttribute('aria-label', t('composer.add.aria'));
  addBtn.setAttribute('aria-haspopup', 'menu');
  addBtn.setAttribute('aria-expanded', 'false');
  addBtn.title = t('composer.add.title');
  addBtn.appendChild(createIcon('plus', { size: 17 }));

  const modelPill = createUiButton({ variant: 'custom', className: 'composer-pill pill-model' });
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

  const permPill = createUiButton({ variant: 'custom', className: 'composer-pill pill-permission' });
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

  const actionBtn = createUiButton({ variant: 'custom', className: 'btn-send' });
  actionBtn.setAttribute('aria-label', t('composer.send'));
  actionBtn.title = t('composer.send');
  actionBtn.appendChild(createIcon('arrow-up', { size: 17, strokeWidth: 2 }));
  actionBtn.addEventListener('click', () => {
    if (isRunning && lastActionMode === 'stop') handlers.onStop();
    else submitCurrent();
  });

  /** Running chat with an empty box: stop. With text: queue the message. */
  let lastActionMode = '';
  function syncAction() {
    const hasText = Boolean(textarea.value.trim() || (lastConv && issueDrafts.get(lastConv)?.length));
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
  draftControls.append(attachBar, issueBar, attachError, textarea, cardBar, fileInput);
  frame.appendChild(card);

  const contextBar = document.createElement('div');
  contextBar.className = 'composer-context';

  const folderPill = createUiButton({ variant: 'custom', className: 'composer-pill pill-folder' });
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
    const project = lastConv.projectId
      ? lastState?.projects.find(item => item.id === lastConv!.projectId) ?? null
      : null;
    if (project && handlers.onOpenFolderScope) {
      handlers.onOpenFolderScope(folderPill);
      return;
    }
    handlers.onOpenFolderPicker?.(isFreeChat(lastConv) ? '~' : lastConv.cwd || '~');
  });

  let activeModelMenu: ModelMenuRecord | null = null;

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
    openPermissionMenu(popover, {
      anchor: permPill,
      conv: lastConv,
      platformMode: lastState?.platformMode,
      onSelect: permission => handlers.onPermissionChange?.(permission),
    });
  });

  let previousConversation: Conversation | null = null;
  let showChatStart = false;
  let chatOpening: Animation | undefined;
  let lastAgentIconKey = '';
  let lastPermIconId = '';
  let lastMenuSignature = '';

  function playChatOpening(from: DOMRect) {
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
  /** Sync composer controls with active conversation and loaded models. */
  function render(state: AppState, conv: Conversation) {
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
      issueTrigger = null;
      textarea.value = drafts.get(conv) ?? '';
      textarea.dispatchEvent(new Event('draft-change'));
      setAttachments([...(draftAttachments.get(conv) ?? [])]);
      showAttachError(draftErrors.get(conv) ?? '');
      previousConversation = conv;
      autoResize();
    }

    isReady = conv.loaded && !conv.archived && !state.storageOpening &&
      !['loading', 'unavailable'].includes(state.platformMode);
    const activeProject = conv.projectId
      ? state.projects.find(item => item.id === conv.projectId) ?? null
      : null;
    const projectFolders = activeProject?.folders ?? [];
    const scopeCheck = activeProject && projectFolders.length > 0
      ? resolveFolderScope(
        { id: activeProject.id, name: activeProject.name, path: activeProject.path, internalPath: activeProject.internalPath ?? undefined },
        projectFolders,
        conv.selectedFolderIds,
      )
      : null;
    const scopeSupport = evaluateScopeSupport({
      agent: conv.activeAgent,
      permission: conv.activePermission,
      additionalDirs: conv.additionalDirs,
      remote: conv.activeAgent === 'agy' && conv.remote,
    });
    sendEnabled = canSendTurn(state, conv) && (scopeCheck ? scopeCheck.valid : true) && scopeSupport.supported;

    // Any loaded, unarchived conversation without messages uses the centered start composer,
    // including empty chats that were already persisted (e.g. reopened or created before the first send).
    const nextChatStart = conv.loaded && !conv.archived && conv.messages.length === 0 && !conv.running;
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

    if (switched) renderIssues();
    textarea.disabled = !isReady;
    addBtn.disabled = !isReady;
    folderPill.disabled = !isReady;
    modelPill.disabled = !isReady;
    permPill.disabled = !isReady;

    const cwd = conv.cwd || '~';
    const free = isFreeChat(conv);
    if (free) {
      folderLabel.textContent = t('chat.free');
      folderPill.title = t('composer.menu.choose_folder');
      folderPill.classList.remove('is-warning');
    } else if (activeProject) {
      const pillInfo = formatScopePillLabel(
        { id: activeProject.id, name: activeProject.name, path: activeProject.path, internalPath: activeProject.internalPath ?? undefined },
        projectFolders,
        conv.selectedFolderIds,
        cwd,
      );
      folderLabel.textContent = pillInfo.text;
      folderPill.title = pillInfo.title;
      folderPill.classList.toggle('is-warning', Boolean(pillInfo.emptySelection));
    } else {
      folderLabel.textContent = formatCwdLabel(cwd);
      folderPill.title = cwd;
      folderPill.classList.remove('is-warning');
    }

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
      modelNameEl.textContent = state.missingClis[conv.activeAgent] ? t('cli.missing.short') : t('composer.model.load_failed');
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

    const permission = describePermission(conv, state?.platformMode);
    if (lastPermIconId !== conv.activePermission) {
      lastPermIconId = conv.activePermission;
      permIconSlot.replaceChildren(createIcon(permission.icon, { size: 14, className: 'pill-icon' }));
    }
    permLabelEl.textContent = permission.label;

    const modelLabel = [modelNameEl.textContent, modelEffortEl.textContent, modelQuotaBadge.textContent]
      .filter(Boolean).join(' · ');
    modelPill.title = modelLabel;
    modelPill.setAttribute('aria-label', t('composer.model.aria_named', { model: modelLabel }));
    permPill.title = permission.title;
    permPill.setAttribute('aria-label', permission.ariaLabel);
    syncAction();

    if (activeModelMenu && popover.isOpen(modelPill)) {
      const sig = [
        conv.activeAgent,
        conv.activeModel,
        conv.activeEffort,
        JSON.stringify(state.loadingModels),
        JSON.stringify(state.modelErrors),
        JSON.stringify(state.missingClis),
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

  /** Put an earlier message's text into the composer so it can be revised and sent again. */
  function editText(text: string, { keepDraft = false }: { keepDraft?: boolean } = {}) {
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

  function addIssue(summary: IssueSummary) {
    const conv = lastConv;
    const issue = draftIssue(summary);
    if (!conv || !isReady || !issue) return false;
    const existing = issueDrafts.get(conv) ?? [];
    if (!existing.some(item => item.number === issue.number && githubRepo(item).toLowerCase() === githubRepo(issue).toLowerCase())) {
      issueDrafts.set(conv, [...existing, issue]);
    }
    const trigger = issueTrigger;
    issueTrigger = null;
    if (trigger?.conv === conv && trigger.text === textarea.value) {
      const { text, attachments } = readDraftFor(conv);
      writeDraftFor(conv, text.slice(0, trigger.position) + text.slice(trigger.position + 1), attachments);
      textarea.setSelectionRange(trigger.position, trigger.position);
    }
    renderIssues();
    syncAction();
    textarea.focus();
    return true;
  }

  return { render, focusInput, editText, addIssue, handleFiles, pillSlot: contextBar, queueSlot, dockSlot };
}
