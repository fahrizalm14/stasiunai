// Phone workspace: the desktop shell (sidebar, topbar, messages, composer) without desktop-only actions.
import { t } from '../core/i18n/index.js';
import { createBrandMarkSvg } from './icon.js';
import { createIcon } from './icons.js';
import { createMessagesView } from './messages.js';
import { MAX_SNAPSHOT_MESSAGES } from '../core/remote/conversation-snapshot.js';
import { createUiButton, createUiElement, createUiTextField } from './primitives.js';
import { createRemoteComposer, type RemoteComposerHandlers } from './remote-browser-composer.js';
import type { RemoteConnection } from './remote-browser-connection.js';
import type { Conversation } from './state.js';
import { quotaLevel } from '../core/quota.js';
import { createQuotaButton } from './quota-button.js';
import type { RemoteBrowserModel } from './remote-browser-model.js';
import { createPopoverMenu } from './conv-menu.js';
import { createRemoteArtifactView } from './remote-browser-artifact.js';
import { createRemoteBrowserSnapshotView, type BrowserSnapshotResult } from './remote-browser-snapshot.js';
import { createRemoteDiffView } from './remote-browser-diff.js';
import { createRemoteNotificationControl } from './remote-notifications.js';
import { createConfirmModal } from './editor-dialogs.js';
import { createPromptModal } from './prompt-modal.js';
import { createSidebarLists, EXPANDED_PROJECTS_KEY } from './sidebar-lists.js';

export interface RemoteWorkspaceHandlers extends RemoteComposerHandlers {
  onSelect: (conversationId: string) => void;
  onNewChat: () => void;
  onReload: () => void;
  onLoadOlder: (conversationId: string) => void;
  onRetryMessage: (conversationId: string, messageId: string) => void;
  isRetryPending: (conversationId: string, messageId: string) => boolean;
  onOpenArtifact: (conversationId: string, messageId: string, path: string) => Promise<Blob | null>;
  onBrowserSnapshot: (conversationId: string) => Promise<BrowserSnapshotResult>;
  onRenameChat: (id: string, title: string) => Promise<boolean>;
  onPinChat: (id: string, pinned: boolean) => Promise<boolean>;
  onArchiveChat: (id: string) => Promise<boolean>;
  onDisconnect: () => void;
  onNotice?: (message: string, tone?: 'info' | 'error') => void;
}

export interface RemoteWorkspaceView {
  hostName: string;
  connection: RemoteConnection;
  /** The first host snapshot arrived, so an empty list really is empty. */
  ready: boolean;
}

const CONNECTION_LABELS: Record<RemoteConnection, string> = {
  connecting: 'Menyambungkan…',
  online: 'Terhubung',
  reconnecting: 'Menyambung ulang…',
  offline: 'Terputus, mencoba lagi…',
};
const CONNECTION_DOTS: Record<RemoteConnection, string> = {
  connecting: 'is-offline', online: 'is-online', reconnecting: 'is-offline', offline: 'is-offline',
};

const noop = (): void => {};

function group(labelText: string, ...children: HTMLElement[]): HTMLElement {
  const section = createUiElement('div', 'sidebar-group');
  section.append(createUiElement('div', 'sidebar-section-label', labelText), ...children);
  return section;
}

function list(className: string): HTMLUListElement {
  const ul = createUiElement('ul', className);
  ul.setAttribute('role', 'list');
  return ul;
}

/** A phone opens with every project expanded, so no chat is hidden; later choices are kept. */
function expandProjectsOnFirstVisit(projectIds: string[]): void {
  try {
    if (localStorage.getItem(EXPANDED_PROJECTS_KEY) === null) {
      localStorage.setItem(EXPANDED_PROJECTS_KEY, JSON.stringify(projectIds));
    }
  } catch {
    // Private mode: projects simply start collapsed.
  }
}

/** Build the shell once; `render` only updates it, so drafts, focus and scrolling survive every sync. */
export function createRemoteWorkspace(model: RemoteBrowserModel, handlers: RemoteWorkspaceHandlers) {
  const narrow = window.matchMedia('(max-width: 760px)');
  const el = createUiElement('div', 'app-shell is-remote-client');

  // Sidebar
  const sidebar = createUiElement('aside', 'sidebar');
  sidebar.setAttribute('aria-label', 'Daftar percakapan');
  const brand = createUiElement('div', 'sidebar-brand');
  const identity = createUiElement('div', 'brand-identity');
  identity.append(createBrandMarkSvg(22), createUiElement('span', 'brand-name', 'StasiunAI'));
  const closeBtn = createUiButton({
    variant: 'custom', className: 'sidebar-toggle-btn', icon: 'panel-left', iconSize: 16,
    ariaLabel: 'Tutup daftar percakapan', onClick: () => setSidebar(false),
  });
  brand.append(identity, createUiElement('div', 'sidebar-brand-spacer'), closeBtn);

  const actions = createUiElement('div', 'sidebar-actions');
  const newChatBtn = createUiButton({ variant: 'custom', className: 'sidebar-nav-btn btn-new-chat', onClick: () => startChat() });
  const newChatLead = createUiElement('span', 'sidebar-nav-lead');
  newChatLead.append(createIcon('plus', { size: 16 }), createUiElement('span', '', t('sidebar.new_chat')));
  newChatBtn.append(newChatLead);
  const search = createUiTextField('search', 'ui-input remote-chat-search');
  search.placeholder = 'Cari chat';
  search.setAttribute('aria-label', 'Cari chat');
  actions.append(newChatBtn, search);

  const scrollBody = createUiElement('div', 'sidebar-scroll');
  const projectListEl = list('project-list');
  const pinnedListEl = list('conv-list');
  const recentListEl = list('conv-list recent-conv-list');
  const recentMoreBtn = createUiButton({ variant: 'custom', className: 'sidebar-more-btn' });
  recentMoreBtn.hidden = true;
  recentMoreBtn.setAttribute('aria-expanded', 'false');
  const projectSection = group(t('sidebar.projects'), projectListEl);
  const pinnedSection = group(t('sidebar.pinned'), pinnedListEl);
  pinnedSection.hidden = true;
  scrollBody.append(projectSection, pinnedSection, group(t('sidebar.conversations'), recentListEl, recentMoreBtn));

  const footer = createUiElement('div', 'sidebar-footer');
  const host = createUiElement('div', 'sidebar-footer-btn remote-host-status');
  const hostDot = createUiElement('span', 'remote-status-dot');
  hostDot.setAttribute('aria-hidden', 'true');
  const hostLabel = createUiElement('span', 'remote-host-switcher-name');
  host.append(hostDot, hostLabel);
  const disconnectBtn = createUiButton({
    variant: 'custom', className: 'sidebar-footer-icon-btn', icon: 'lock', iconSize: 16,
    ariaLabel: 'Putuskan koneksi', title: 'Putuskan koneksi', onClick: () => handlers.onDisconnect(),
  });
  const quotaButton = createQuotaButton(anchor => composer.openQuota(anchor));
  quotaButton.el.hidden = true;
  const notificationControl = createRemoteNotificationControl({
    ...(handlers.onNotice ? { onNotice: handlers.onNotice } : {}),
  });
  const notifyRow = createUiElement('div', 'remote-notify-row');
  notifyRow.append(notificationControl.button);
  footer.append(host, quotaButton.el, disconnectBtn);
  sidebar.append(brand, actions, scrollBody, notifyRow, footer);

  const menu = createPopoverMenu(el);
  const confirmArchive = createConfirmModal(el);
  const promptTitle = createPromptModal(el, 'remote-rename');
  function renderSidebarLists(): void {
    projectSection.hidden = !model.state.projects.length || Boolean(search.value.trim());
    renderLists?.(model.state, search.value);
  }
  search.addEventListener('input', renderSidebarLists);

  // Built with the first host data, because the lists read the expanded projects only once.
  let renderLists: ReturnType<typeof createSidebarLists> | null = null;
  const createLists = () => createSidebarLists({ projectListEl, pinnedSection, pinnedListEl, recentListEl, recentMoreBtn }, {
    onSelectConversation(id) {
      if (narrow.matches) setSidebar(false);
      handlers.onSelect(id);
    },
    onRenameConversation: noop,
    onRequestRename(conversation) {
      promptTitle({
        title: 'Ganti nama chat',
        label: 'Nama chat',
        initialValue: conversation.title,
        confirmLabel: 'Simpan',
        onSubmit: async title => {
          if (!title || title.length > 120) throw new Error('Nama chat harus berisi 1 sampai 120 karakter.');
          if (title !== conversation.title && !await handlers.onRenameChat(conversation.id, title)) {
            throw new Error('Gagal mengirim nama chat.');
          }
        },
      });
    },
    async onTogglePin(id, pinned) {
      await handlers.onPinChat(id, pinned);
    },
    onArchiveConversation(id) {
      const conversation = model.summary(id);
      if (!conversation) return;
      return new Promise<void>(resolve => confirmArchive({
        title: 'Arsipkan chat?',
        body: `“${conversation.title}” akan dipindahkan ke arsip.`,
        confirmLabel: 'Arsipkan',
        danger: true,
        onConfirm: async () => {
          if (!await handlers.onArchiveChat(id)) throw new Error('Gagal mengirim permintaan arsip.');
        },
        onClose: resolve,
      }));
    },
    onEditProject: noop,
    onArchiveProject: noop,
    onOpenMenu: menu.open,
    canManageConversation: conv => online && model.canManageChats() && Boolean(model.summary(conv.id)),
    getConversationStatus: conv => model.summary(conv.id)?.status ?? null,
  });

  // Chat column
  const main = createUiElement('main', 'chat-main');
  const topbar = createUiElement('header', 'chat-topbar');
  const topLeft = createUiElement('div', 'chat-topbar-left');
  const openBtn = createUiButton({
    variant: 'custom', className: 'topbar-sidebar-btn', icon: 'panel-left', iconSize: 16,
    ariaLabel: 'Buka daftar percakapan', onClick: () => setSidebar(true),
  });
  const title = createUiElement('div', 'chat-topbar-title');
  topLeft.append(openBtn, title);
  const connection = createUiElement('div', 'remote-connection-note');
  connection.setAttribute('role', 'status');
  const browserSnapshot = createRemoteBrowserSnapshotView(handlers.onBrowserSnapshot);
  const topBrowserBtn = createUiButton({
    variant: 'custom', className: 'sidebar-footer-icon-btn remote-browser-btn', icon: 'globe', iconSize: 18,
    ariaLabel: 'Browser chat', title: 'Browser chat',
    onClick() {
      const conv = model.active();
      if (conv && !model.isDraft(conv.id) && model.hasFileTransfers()) browserSnapshot.open(conv.id);
    },
  });
  topBrowserBtn.hidden = true;
  const topNewBtn = createUiButton({
    variant: 'custom', className: 'sidebar-footer-icon-btn remote-new-chat-btn', icon: 'plus', iconSize: 18,
    ariaLabel: t('sidebar.new_chat'), title: t('sidebar.new_chat'), onClick: () => startChat(),
  });
  topbar.append(topLeft, connection, topBrowserBtn, topNewBtn);

  const messagesEl = createUiElement('div');
  const diff = createRemoteDiffView();
  const artifact = createRemoteArtifactView(handlers.onOpenArtifact);
  let online = false;
  const messages = createMessagesView(messagesEl, {
    canOpenArtifact: () => model.hasFileTransfers(),
    onOpenArtifact(path, messageId) {
      const conv = model.active();
      if (conv && model.hasFileTransfers()) void artifact.open(conv.id, messageId, path);
    },
    onOpenTurnChanges(path, messageId) {
      const message = model.active()?.messages.find(item => item.id === messageId);
      if (message) diff.open(path, message.steps ?? []);
    },
    onRetry(messageId) {
      const conv = model.active();
      if (online && conv?.messages.some(message => message.id === messageId && message.canRetryRemotely)) {
        handlers.onRetryMessage(conv.id, messageId);
      }
    },
    retryState(message) {
      if (!message.canRetryRemotely || message.status !== 'error') return 'hidden';
      const conversationId = model.state.activeConversationId;
      return online && !handlers.isRetryPending(conversationId, message.id) ? 'ready' : 'disabled';
    },
  });
  const empty = createUiElement('div', 'remote-empty-chat');
  const reload = createUiElement('div', 'remote-history-reload');
  reload.append(createUiButton({ label: 'Muat ulang riwayat', icon: 'refresh', size: 'sm', onClick: () => handlers.onReload() }));
  const truncated = createUiElement('p', 'remote-history-note', 'Pesan yang lebih lama hanya tersedia di Mac.');
  const older = createUiElement('div', 'remote-history-older');
  const olderBtn = createUiButton({
    label: 'Muat pesan lama', size: 'sm', variant: 'ghost',
    onClick() {
      const conv = model.active();
      if (!conv) return;
      loadingOlder = { id: conv.id, count: conv.messages.length };
      olderBtn.disabled = true;
      handlers.onLoadOlder(conv.id);
    },
  });
  older.append(olderBtn);
  let loadingOlder: { id: string; count: number } | null = null;
  let shown: { id: string; firstId: string | undefined } | null = null;
  const composer = createRemoteComposer(el, handlers);
  // Both scroll away with the messages instead of taking a fixed strip of a small screen.
  const scroller = messagesEl.querySelector<HTMLElement>('.messages-scroll') ?? messagesEl;
  scroller.prepend(older, truncated);
  main.append(topbar, messagesEl, empty, reload, composer.el);
  el.append(sidebar, main, diff.el, artifact.el, browserSnapshot.el, notificationControl.dialog);

  function startChat(): void {
    if (narrow.matches) setSidebar(false);
    handlers.onNewChat();
  }

  /** Older messages are added above, so the message being read must stay where it is. */
  function renderMessages(conv: Conversation): void {
    const firstId = conv.messages[0]?.id;
    const prepended = shown?.id === conv.id && shown.firstId !== undefined && shown.firstId !== firstId
      && conv.messages.some(message => message.id === shown?.firstId);
    const row = prepended ? scroller.querySelector<HTMLElement>('.msg-row') : null;
    const before = row?.getBoundingClientRect().top ?? 0;
    const hasOlder = conv.loaded && model.isTruncated(conv.id);
    const atLimit = conv.messages.length >= MAX_SNAPSHOT_MESSAGES;
    older.hidden = !hasOlder || atLimit;
    truncated.hidden = !hasOlder || !atLimit;
    messages.render(conv);
    if (row?.isConnected) {
      // Off-screen rows only have an estimated height; give the new ones their real height first.
      for (let el = row.previousElementSibling; el instanceof HTMLElement; el = el.previousElementSibling) {
        el.style.contentVisibility = 'visible';
      }
      scroller.scrollTop += row.getBoundingClientRect().top - before;
    }
    shown = { id: conv.id, firstId };
  }

  function setSidebar(open: boolean): void {
    el.classList.toggle('is-sidebar-collapsed', !open);
    openBtn.setAttribute('aria-expanded', String(open));
    if (!open) menu.close();
    if (!narrow.matches) return;
    if (open) closeBtn.focus({ preventScroll: true });
    else if (sidebar.contains(document.activeElement)) openBtn.focus({ preventScroll: true });
  }
  const isDrawerOpen = () => narrow.matches && !el.classList.contains('is-sidebar-collapsed');
  // The scrim is a pseudo element of the shell, so a tap on it lands on the shell itself.
  el.addEventListener('click', event => {
    if (event.target === el && isDrawerOpen()) setSidebar(false);
  });
  el.addEventListener('keydown', event => {
    if (event.key === 'Escape' && isDrawerOpen()) setSidebar(false);
  });
  setSidebar(!narrow.matches);

  return {
    el,
    restoreDraft: composer.restoreDraft,
    clearDrafts: composer.clearDrafts,
    closeDiff: diff.close,
    closeArtifact: artifact.close,
    closeBrowser: browserSnapshot.close,
    closeNotifications: notificationControl.close,
    syncNotifications: notificationControl.sync,
    /** Allow another try after the Mac did not send the older messages. */
    olderFailed(): void {
      loadingOlder = null;
      olderBtn.disabled = false;
    },
    render(view: RemoteWorkspaceView): void {
      online = view.connection === 'online';
      const conv = model.active();
      hostLabel.textContent = view.hostName;
      hostDot.className = `remote-status-dot ${CONNECTION_DOTS[view.connection]}`;
      host.title = `${view.hostName} · ${CONNECTION_LABELS[view.connection]}`;
      connection.textContent = view.connection === 'online' ? '' : CONNECTION_LABELS[view.connection];
      el.classList.toggle('can-manage-chats', model.canManageChats());
      search.hidden = !view.ready;
      if (view.ready) {
        if (!renderLists) {
          expandProjectsOnFirstVisit(model.state.projects.map(project => project.id));
          renderLists = createLists();
        }
        renderSidebarLists();
      }

      title.textContent = conv?.title ?? view.hostName;
      const isDraft = Boolean(conv && model.isDraft(conv.id));
      const isStarting = isDraft && model.isDraftSent();
      const blank = !conv || isDraft && !conv.messages.length;
      topBrowserBtn.hidden = !view.ready || !conv || isDraft || !model.hasFileTransfers();
      topNewBtn.hidden = !view.ready || isDraft;
      newChatBtn.disabled = !view.ready;
      messagesEl.hidden = blank;
      empty.hidden = !blank;
      if (isDraft) empty.textContent = isStarting ? 'Memulai chat di Mac…' : 'Pilih proyek dan model, lalu tulis pesan pertama.';
      else empty.textContent = view.ready ? 'Belum ada percakapan di Mac ini.' : 'Memuat percakapan…';
      reload.hidden = !conv || conv.loaded || !conv.loadError;
      if (loadingOlder && (loadingOlder.id !== conv?.id || conv.messages.length > loadingOlder.count)) loadingOlder = null;
      olderBtn.disabled = Boolean(loadingOlder) || view.connection !== 'online';
      if (conv && !blank) renderMessages(conv);
      const quota = model.quota();
      quotaButton.el.hidden = !quota;
      quotaButton.render(quota ? quotaLevel(quota, conv?.activeAgent ?? 'claude', conv?.activeModel) : null);
      composer.render({ state: model.state, conv, online: view.connection === 'online', isDraft, isStarting,
        ...(conv ? { queue: model.queue(conv.id), worktree: model.worktree(conv.id) } : {}),
        commit: model.projectCommit(conv?.projectId),
        hasPermissions: model.hasPermissions(), hasFileTransfers: model.hasFileTransfers(), quota,
      });
    },
  };
}
