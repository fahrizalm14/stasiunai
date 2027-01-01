// Phone composer: the desktop composer card reduced to a draft, the turn dock and one send/stop button.
import { t } from '../core/i18n/index.js';
import { isAgentQuotaExhausted, type QuotaSnapshot } from '../core/quota.js';
import { getAgentLabel } from './agents.js';
import { getEffortLabel, openModelMenu } from './model-menu.js';
import { createPopover } from './popover.js';
import { createAgentIcon, createIcon } from './icons.js';
import { createUiButton, createUiElement, createUiTextarea } from './primitives.js';
import { formatCwdLabel } from './time.js';
import { createTurnDock } from './turn-dock.js';
import { selectedModel } from './state.js';
import { createQueueStrip } from './task-panel.js';
import { phoneQueueSource, type RemoteQueueAction } from './remote-queue.js';
import { openQuotaPopover } from './quota-popover.js';
import { createRemotePermissionPill } from './remote-permission-pill.js';
import { createRemoteWorktreePill } from './remote-worktree-pill.js';
import { createRemoteBrowserAttachments } from './remote-browser-attachments.js';
import type { RemoteQueueSnapshot, RemoteWorktreeSnapshot } from '../core/remote/conversation-snapshot.js';
import type { AgentId, AppState, Conversation, EffortLevel, PermissionPreset } from './state.js';

export interface RemoteComposerView {
  state: AppState;
  conv: Conversation | null;
  online: boolean;
  /** An unsent chat may still change its project. */
  isDraft: boolean;
  /** The Mac is still creating this chat. */
  isStarting: boolean;
  queue?: RemoteQueueSnapshot;
  worktree?: RemoteWorktreeSnapshot;
  /** Latest commit of the chat's Git project, or null. */
  commit: string | null;
  /** The Mac accepts permission changes from a phone. */
  hasPermissions: boolean;
  hasFileTransfers?: boolean;
  /** Null when the Mac does not share its quota. */
  quota: QuotaSnapshot | null;
}

export interface RemoteComposerHandlers {
  onSelectModel: (conversationId: string, agent: AgentId, model: string, effort: EffortLevel) => void;
  onSelectPermission: (conversationId: string, permission: PermissionPreset | null) => void;
  onRefreshQuota: () => void;
  onSelectProject: (projectId: string | null) => void;
  onSelectWorktree: (useWorktree: boolean) => void;
  onQueueAction: (conversationId: string, action: RemoteQueueAction, itemId?: string) => void;
  /** Resolves to false when the Mac did not receive the message; the draft is then kept. */
  onSend: (conversationId: string, text: string, files: File[], onProgress: (message: string) => void) => Promise<boolean>;
  onStop: (conversationId: string) => Promise<boolean>;
  onAnswerApproval: (conversationId: string, approvalId: string, allow: boolean) => void;
  onAnswerQuestion: (conversationId: string, messageId: string, answer: string) => Promise<boolean>;
  onDismissQuestion: (conversationId: string, messageId: string) => void;
}

export function createRemoteComposer(mountPoint: HTMLElement, handlers: RemoteComposerHandlers) {
  const el = createUiElement('div', 'composer-shell');
  const inner = createUiElement('div', 'composer-inner');
  const frame = createUiElement('div', 'composer-frame');
  const card = createUiElement('div', 'composer-card');
  const context = createUiElement('div', 'composer-context');
  const folder = createUiButton({ variant: 'custom', className: 'composer-pill pill-folder', onClick: () => openProjects() });
  folder.setAttribute('aria-haspopup', 'menu');
  const folderChevron = createIcon('chevron-down', { size: 13, className: 'pill-chevron' });
  const folderLabel = createUiElement('span', 'pill-label');
  folder.append(createIcon('folder', { size: 14, className: 'pill-icon' }), folderLabel, folderChevron);
  const popover = createPopover(mountPoint, { restoreFocusOnDismiss: true });
  const worktree = createRemoteWorktreePill(popover, useWorktree => handlers.onSelectWorktree(useWorktree));
  context.append(folder, worktree.el);

  const surface = createUiElement('div', 'composer-surface');
  const dockSlot = createUiElement('div', 'composer-dock-slot');
  const queueSlot = createUiElement('div', 'composer-queue-slot');
  const draftArea = createUiElement('div', 'composer-draft-controls');
  const textarea = createUiTextarea('composer-textarea ui-field-embedded');
  textarea.rows = 1;
  textarea.placeholder = t('composer.placeholder');
  textarea.setAttribute('aria-label', t('composer.aria.message'));

  const bar = createUiElement('div', 'composer-card-bar');
  const barLeft = createUiElement('div', 'composer-card-bar-left');
  const barRight = createUiElement('div', 'composer-card-bar-right');
  const model = createUiButton({ variant: 'custom', className: 'composer-pill pill-model', onClick: () => openModels() });
  model.setAttribute('aria-haspopup', 'menu');
  const modelIcon = createUiElement('span', 'pill-icon-slot');
  const modelLabel = createUiElement('span', 'pill-label');
  const effortLabel = createUiElement('span', 'pill-muted');
  const quotaBadge = createUiElement('span', 'pill-quota-badge', t('composer.model.quota_exhausted'));
  quotaBadge.hidden = true;
  model.append(modelIcon, modelLabel, effortLabel, quotaBadge, createIcon('chevron-down', { size: 13, className: 'pill-chevron' }));
  const permission = createRemotePermissionPill(popover, (id, value) => handlers.onSelectPermission(id, value));
  barLeft.append(model, permission.el);
  const sendBtn = createUiButton({ variant: 'custom', className: 'btn-send' });
  const attachments = createRemoteBrowserAttachments(popover, syncButton, () => void submit());
  barRight.append(attachments.button, sendBtn);
  bar.append(barLeft, barRight);
  draftArea.append(textarea, attachments.el, bar, ...attachments.inputs);
  surface.append(dockSlot, queueSlot, draftArea);
  card.append(context, surface);
  frame.append(card);
  inner.append(frame);
  el.append(inner);

  const drafts = new Map<string, string>();
  const sending = new Set<string>();
  let conv: Conversation | null = null;
  let online = true;
  let state: AppState | null = null;
  let isDraft = false;
  let isStarting = false;
  let hasFileTransfers = false;
  let workspaceVersion = 0;
  let shownAgent = '';
  let quota: QuotaSnapshot | null = null;
  let quotaPopover: ReturnType<typeof openQuotaPopover> = null;

  const dock = createTurnDock({
    onAnswerApproval(messageId, approvalId, allow) {
      const message = conv?.messages.find(item => item.id === messageId);
      if (!conv || !message) return false;
      // Hide the request at once; the next snapshot restores it when the Mac did not get the answer.
      message.approvals = (message.approvals ?? []).filter(item => item.id !== approvalId);
      handlers.onAnswerApproval(conv.id, approvalId, allow);
      return true;
    },
    onAnswerQuestion: (messageId, answer) => conv ? handlers.onAnswerQuestion(conv.id, messageId, answer) : false,
    onDismissQuestion: messageId => { if (conv) handlers.onDismissQuestion(conv.id, messageId); },
  });
  dockSlot.append(dock.el);

  const strip = createQueueStrip({
    onCancel: id => { if (conv) handlers.onQueueAction(conv.id, 'cancel', id); },
    onSendNow: id => { if (conv) handlers.onQueueAction(conv.id, 'send_now', id); },
    onResume: id => handlers.onQueueAction(id, 'resume'),
    onRetryQuota: id => handlers.onQueueAction(id, 'retry_quota'),
  });
  queueSlot.append(strip.el);

  function openQuota(anchor: HTMLElement): void {
    if (!quota) return;
    let latest = quota;
    quotaPopover = openQuotaPopover(popover, {
      anchor,
      getSnapshot: () => (latest = quota ?? latest),
      onRefresh: () => handlers.onRefreshQuota(),
    });
  }

  function openModels(): void {
    const target = conv;
    if (!target || !state) return;
    openModelMenu(popover, {
      anchor: model, state, conv: target,
      onSelectModel: (agent, modelId, effort) => handlers.onSelectModel(target.id, agent, modelId, effort),
      ...(quota ? { getQuota: () => quota, onOpenQuota: openQuota } : {}),
    });
  }

  function openProjects(): void {
    if (!conv || !state || !isDraft) return;
    const current = conv.projectId ?? null;
    popover.openMenu({
      anchor: folder, title: 'Proyek', align: 'left', preferAbove: true,
      items: [
        { label: 'Tanpa proyek', icon: 'message', role: 'menuitemradio', checked: current === null, onSelect: () => handlers.onSelectProject(null) },
        ...state.projects.map(project => ({
          label: project.name, description: formatCwdLabel(project.path), icon: 'folder' as const,
          role: 'menuitemradio' as const, checked: current === project.id,
          onSelect: () => handlers.onSelectProject(project.id),
        })),
      ],
    });
  }

  function resize(): void {
    textarea.style.height = 'auto';
    if (textarea.value) textarea.style.height = `${textarea.scrollHeight}px`;
  }

  function syncButton(): void {
    const hasFiles = hasFileTransfers && Boolean(conv && attachments.files(conv.id).length);
    const hasContent = hasFiles || textarea.value.trim() !== '';
    const stop = Boolean(conv?.running) && !hasContent;
    const mode = stop ? 'stop' : 'send';
    if (sendBtn.dataset.mode !== mode) {
      sendBtn.dataset.mode = mode;
      sendBtn.classList.toggle('is-stop', stop);
      sendBtn.replaceChildren(stop ? createIcon('square', { size: 18 }) : createIcon('arrow-up', { size: 17, strokeWidth: 2 }));
    }
    const label = stop ? t('composer.stop') : t(conv?.running ? 'composer.queue' : 'composer.send');
    sendBtn.setAttribute('aria-label', label);
    sendBtn.title = label;
    const locked = !conv || !online || isStarting || sending.has(conv.id);
    sendBtn.disabled = locked || (!stop && !hasContent);
    attachments.render(conv?.id ?? '', hasFileTransfers, locked || Boolean(conv && !conv.loaded && !isDraft));
  }

  async function submit(): Promise<void> {
    const target = conv;
    if (!target || sendBtn.disabled) return;
    const text = textarea.value.trim();
    const files = hasFileTransfers ? attachments.files(target.id) : [];
    const version = workspaceVersion;
    sending.add(target.id);
    syncButton();
    try {
      const ok = text || files.length
        ? await handlers.onSend(target.id, text, files, message => {
          if (version === workspaceVersion) attachments.setStatus(target.id, message);
        })
        : await handlers.onStop(target.id);
      if (version !== workspaceVersion) return;
      if (!ok && files.length) attachments.setStatus(target.id, 'Lampiran belum terkirim.', true);
      if (!ok || (!text && !files.length)) return;
      if (files.length) attachments.clear(target.id);
      // The user may have switched chats or kept typing while the request was on its way.
      if (conv?.id !== target.id) {
        if (drafts.get(target.id)?.trim() === text) drafts.delete(target.id);
      } else if (textarea.value.trim() === text) {
        textarea.value = '';
        drafts.delete(target.id);
        resize();
      }
    } finally {
      if (version === workspaceVersion) {
        sending.delete(target.id);
        syncButton();
      }
    }
  }

  textarea.addEventListener('input', () => {
    if (conv) drafts.set(conv.id, textarea.value);
    resize();
    syncButton();
  });
  textarea.addEventListener('keydown', event => {
    if (event.key !== 'Enter' || event.shiftKey || event.isComposing) return;
    // On touch keyboards Enter is the only way to add a line.
    if (window.matchMedia('(hover: none)').matches) return;
    event.preventDefault();
    void submit();
  });
  sendBtn.addEventListener('click', () => void submit());

  return {
    el,
    openQuota,
    clearDrafts() {
      workspaceVersion++;
      attachments.clearAll();
      sending.clear();
      drafts.clear();
      textarea.value = '';
      resize();
      syncButton();
    },
    /** Put a rejected message back, unless the user already wrote something else. */
    restoreDraft(conversationId: string, text: string): void {
      const current = conv?.id === conversationId ? textarea.value : drafts.get(conversationId) ?? '';
      if (current.trim()) return;
      drafts.set(conversationId, text);
      if (conv?.id !== conversationId) return;
      textarea.value = text;
      resize();
      syncButton();
    },
    render(view: RemoteComposerView): void {
      const next = view.conv;
      const switched = next?.id !== conv?.id;
      if (switched || view.isStarting) popover.close();
      state = view.state;
      isDraft = view.isDraft && !view.isStarting;
      isStarting = view.isStarting;
      hasFileTransfers = view.hasFileTransfers === true;
      conv = next;
      online = view.online;
      quota = view.quota;
      mountPoint.classList.toggle('has-host-quota', Boolean(quota));
      quotaPopover?.refresh();
      el.hidden = !next;
      if (!next) return;
      if (switched) {
        textarea.value = drafts.get(next.id) ?? '';
        resize();
      }
      dock.render(next);
      strip.render(next, phoneQueueSource(view.queue));
      worktree.render({ conv: next, isDraft: view.isDraft, editable: isDraft, commit: view.commit, worktree: view.worktree });
      const project = view.state.projects.find(item => item.id === next.projectId);
      folder.hidden = !next.loaded && !view.isDraft;
      folderLabel.textContent = project?.name ?? (view.isDraft ? 'Pilih proyek' : formatCwdLabel(next.cwd));
      folder.title = next.cwd;
      // The project of a running chat is fixed, so its pill is only a label.
      folder.disabled = !isDraft;
      folderChevron.toggleAttribute('hidden', !isDraft);
      if (shownAgent !== next.activeAgent) {
        shownAgent = next.activeAgent;
        modelIcon.replaceChildren(createAgentIcon(next.activeAgent, 15));
      }
      const chosen = selectedModel(view.state, next);
      modelLabel.textContent = chosen?.label ?? (next.activeModel || getAgentLabel(next.activeAgent));
      effortLabel.textContent = chosen?.efforts?.length ? getEffortLabel(next.activeEffort) : '';
      effortLabel.hidden = !effortLabel.textContent;
      const locked = !view.online || view.isStarting || (!next.loaded && !view.isDraft);
      const exhausted = isAgentQuotaExhausted(quota, next.activeAgent, chosen?.id || next.activeModel);
      quotaBadge.hidden = !exhausted;
      model.disabled = locked;
      model.setAttribute('aria-label', `Model: ${modelLabel.textContent}${exhausted ? ` · ${quotaBadge.textContent}` : ''}`);
      permission.render({ conv: next, supported: view.hasPermissions, disabled: locked });
      syncButton();
    },
  };
}
