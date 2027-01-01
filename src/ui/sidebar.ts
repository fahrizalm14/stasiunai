import { createQuotaButton } from './quota-button.js';
import { createUiButton } from './primitives.js';
// Left sidebar component: brand, icon nav (new chat, search modal trigger), collapsible projects, conversations, footer.

import { createBrandMarkSvg } from './icon.js';
import { createIcon } from './icons.js';
import { createSidebarLists } from './sidebar-lists.js';
import { createRemoteHostSwitcher, type RemoteHostSwitcherHandlers } from './remote-host-switcher.js';
import { getLocale, t, type Locale } from '../core/i18n/index.js';
import type { AppState, Conversation, Project } from './state.js';
import type { MenuItem } from './conv-menu.js';
import type { sidebarConversationStatus } from './task-panel.js';

export interface SidebarHandlers {
  onNewChat: () => void;
  onNewChatInProject?: (projectId: string) => void;
  onOpenSearch?: () => void;
  onSelectConversation: (id: string) => void;
  onRenameConversation: (id: string, title: string) => void | Promise<void>;
  onMoveConversation?: (id: string, projectId: string) => void | Promise<void>;
  onOpenMoveDialog?: (id: string) => void;
  onTogglePin: (id: string) => void | Promise<void>;
  onArchiveConversation: (id: string) => void | Promise<void>;
  onDeleteConversation?: (id: string, title: string) => void;
  onNewProject: () => void;
  onEditProject: (project: Project) => void;
  onTogglePinProject?: (id: string, pinned: boolean) => void | Promise<void>;
  onArchiveProject: (id: string) => void | Promise<void>;
  onDeleteProject?: (id: string, name: string) => void;
  onOpenMenu: (opts: { anchor?: HTMLElement; x?: number; y?: number; items: MenuItem[] }) => void;
  getQuotaLevel?: (state: AppState) => { remaining: number | null; tone?: string; title?: string } | null;
  onOpenSettings: () => void;
  onOpenQuota?: (anchor: HTMLElement) => void;
  toggleButton?: HTMLElement;
  onStopConversation?: (id: string) => void;
  getConversationStatus?: (conv: Conversation) => ReturnType<typeof sidebarConversationStatus>;
  hasAgentBrowser?: (conv: Conversation) => boolean;
  remote?: RemoteHostSwitcherHandlers;
}

/** Create and manage the sidebar UI. */
export function createSidebar(container: HTMLElement, handlers: SidebarHandlers) {
  container.className = 'sidebar';

  // Brand row: same height as the chat topbar, doubles as the window drag strip.
  const brandRow = document.createElement('div');
  brandRow.className = 'sidebar-brand';
  brandRow.setAttribute('data-tauri-drag-region', 'deep');

  const brandLeft = document.createElement('div');
  brandLeft.className = 'brand-identity';
  brandLeft.appendChild(createBrandMarkSvg(22));

  const brandName = document.createElement('span');
  brandName.className = 'brand-name';
  brandName.textContent = 'StasiunAI';
  brandLeft.appendChild(brandName);

  const modeBadge = document.createElement('span');
  modeBadge.className = 'mode-badge';
  modeBadge.hidden = true;

  const brandSpacer = document.createElement('span');
  brandSpacer.className = 'sidebar-brand-spacer';
  brandRow.append(brandLeft, modeBadge, brandSpacer);
  if (handlers.toggleButton) brandRow.appendChild(handlers.toggleButton);

  // Top icon menu: Chat baru + Cari (opens search modal)
  const actions = document.createElement('div');
  actions.className = 'sidebar-actions';

  const newChatBtn = createUiButton({ variant: 'custom', className: 'sidebar-nav-btn btn-new-chat' });
  const newChatLead = document.createElement('span');
  newChatLead.className = 'sidebar-nav-lead';
  newChatLead.append(createIcon('plus', { size: 16 }));
  const newChatLabel = document.createElement('span');
  newChatLead.appendChild(newChatLabel);
  const newChatHint = document.createElement('kbd');
  newChatHint.className = 'sidebar-kbd';
  newChatHint.textContent = '⌘N';
  newChatBtn.append(newChatLead, newChatHint);
  newChatBtn.addEventListener('click', () => handlers.onNewChat());

  const searchToggleBtn = createUiButton({ variant: 'custom', className: 'sidebar-nav-btn btn-search-toggle' });
  const searchLead = document.createElement('span');
  searchLead.className = 'sidebar-nav-lead';
  searchLead.append(createIcon('search', { size: 16 }));
  const searchBtnLabel = document.createElement('span');
  searchLead.appendChild(searchBtnLabel);
  const searchHint = document.createElement('kbd');
  searchHint.className = 'sidebar-kbd';
  searchHint.textContent = '⌘K';
  searchToggleBtn.append(searchLead, searchHint);
  searchToggleBtn.addEventListener('click', () => handlers.onOpenSearch?.());

  actions.append(newChatBtn, searchToggleBtn);

  // Scrollable middle body: Projects + Pinned + Conversations (always visible together)
  const scrollBody = document.createElement('div');
  scrollBody.className = 'sidebar-scroll';

  // Projects section
  const projectSection = document.createElement('div');
  projectSection.className = 'sidebar-group';

  const projectHeader = document.createElement('div');
  projectHeader.className = 'sidebar-section-header';

  const projectLabel = document.createElement('div');
  projectLabel.className = 'sidebar-section-label';

  const newProjectBtn = createUiButton({ variant: 'custom', className: 'btn-section-action' });
  newProjectBtn.appendChild(createIcon('plus', { size: 15 }));
  newProjectBtn.addEventListener('click', () => handlers.onNewProject());

  projectHeader.append(projectLabel, newProjectBtn);

  const projectListEl = document.createElement('ul');
  projectListEl.className = 'project-list';
  projectListEl.setAttribute('role', 'list');

  projectSection.append(projectHeader, projectListEl);

  // Pinned conversations section
  const pinnedSection = document.createElement('div');
  pinnedSection.className = 'sidebar-group';
  pinnedSection.hidden = true;

  const pinnedLabel = document.createElement('div');
  pinnedLabel.className = 'sidebar-section-label';

  const pinnedListEl = document.createElement('ul');
  pinnedListEl.className = 'conv-list';
  pinnedListEl.setAttribute('role', 'list');

  pinnedSection.append(pinnedLabel, pinnedListEl);

  // Conversations section (unassigned to any project)
  const recentSection = document.createElement('div');
  recentSection.className = 'sidebar-group';

  const recentLabel = document.createElement('div');
  recentLabel.className = 'sidebar-section-label';

  const recentListEl = document.createElement('ul');
  recentListEl.className = 'conv-list recent-conv-list';
  recentListEl.setAttribute('role', 'list');

  // Shown only when the list is longer than its visible limit (see sidebar-lists.js).
  const recentMoreBtn = createUiButton({ variant: 'custom', className: 'sidebar-more-btn' });
  recentMoreBtn.hidden = true;
  recentMoreBtn.setAttribute('aria-expanded', 'false');

  recentSection.append(recentLabel, recentListEl, recentMoreBtn);

  const archiveSection = document.createElement('details');
  archiveSection.className = 'sidebar-group sidebar-archive';
  archiveSection.hidden = true;
  const archiveLabel = document.createElement('summary');
  archiveLabel.className = 'sidebar-section-label';
  const archiveLabelText = document.createElement('span');
  archiveLabelText.className = 'sidebar-section-label-text';
  const archiveCount = document.createElement('span');
  archiveCount.className = 'sidebar-section-count';
  archiveCount.hidden = true;
  archiveLabel.append(archiveLabelText, archiveCount);
  const archiveListEl = document.createElement('ul');
  archiveListEl.className = 'conv-list archive-list';
  archiveListEl.setAttribute('role', 'list');
  archiveSection.append(archiveLabel, archiveListEl);

  scrollBody.append(pinnedSection, recentSection, projectSection, archiveSection);

  // Footer: Settings + compact quota meter for the selected agent (theme lives in Settings).
  const footer = document.createElement('div');
  footer.className = 'sidebar-footer';

  const settingsBtn = createUiButton({ variant: 'custom', className: 'sidebar-footer-btn btn-settings' });
  settingsBtn.append(createIcon('settings', { size: 16 }));
  const settingsLabel = document.createElement('span');
  settingsBtn.appendChild(settingsLabel);
  settingsBtn.addEventListener('click', () => handlers.onOpenSettings());

  const quotaButton = createQuotaButton(anchor => handlers.onOpenQuota?.(anchor));

  const remoteSwitcher = handlers.remote ? createRemoteHostSwitcher(handlers.remote, container.ownerDocument?.body) : null;

  footer.append(settingsBtn, quotaButton.el);

  container.replaceChildren(...(remoteSwitcher ? [brandRow, actions, scrollBody, remoteSwitcher.el, footer] : [brandRow, actions, scrollBody, footer]));

  // Static labels follow the active language. render() re-applies them when the language changes.
  let appliedLocale: Locale | null = null;
  function applyStaticLabels() {
    newChatBtn.title = `${t('sidebar.new_chat')} (⌘N)`;
    newChatLabel.textContent = t('sidebar.new_chat');
    searchToggleBtn.title = `${t('sidebar.search')} (⌘K)`;
    searchBtnLabel.textContent = t('sidebar.search');
    projectLabel.textContent = t('sidebar.projects');
    newProjectBtn.setAttribute('aria-label', t('sidebar.new_project'));
    newProjectBtn.title = t('sidebar.new_project');
    pinnedLabel.textContent = t('sidebar.pinned');
    recentLabel.textContent = t('chat.free');
    archiveLabelText.textContent = t('sidebar.archived_chats');
    settingsBtn.title = t('sidebar.settings');
    settingsLabel.textContent = t('sidebar.settings');
    appliedLocale = getLocale();
  }
  applyStaticLabels();

  let pluginOpen = false;
  let latestState: AppState | undefined;
  const renderLists = createSidebarLists({
    projectListEl,
    pinnedSection,
    pinnedListEl,
    recentListEl,
    recentMoreBtn,
    archiveSection,
    archiveListEl,
    archiveLabel,
    archiveCount,
    focusFallback: () => newChatBtn.focus(),
  }, handlers);

  /** Render sidebar from latest state. */
  function render(state: AppState): void {
    if (appliedLocale !== getLocale()) applyStaticLabels();
    // Lets CSS reserve room for the macOS traffic lights (hiddenInset window) only in the desktop app.
    if (document.documentElement.dataset.platform !== state.platformMode) {
      document.documentElement.dataset.platform = state.platformMode;
    }
    if (state.platformMode === 'bridge') {
      modeBadge.textContent = 'Bridge';
      modeBadge.hidden = false;
    } else if (state.platformMode === 'fake' || state.platformMode === 'demo') {
      modeBadge.textContent = 'Demo';
      modeBadge.hidden = false;
    } else {
      modeBadge.hidden = true;
    }

    quotaButton.render(handlers.getQuotaLevel?.(state) ?? null);

    latestState = state;
    remoteSwitcher?.render();
    renderLists(pluginOpen ? { ...state, activeConversationId: '' } : state);
  }

  function setPluginOpen(open: boolean): void {
    pluginOpen = open;
    if (latestState) render(latestState);
  }

  return { render, setPluginOpen };
}
