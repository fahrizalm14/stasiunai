import { createUiButton, createUiTextField } from './primitives.js';
// Sidebar lists: collapsible project groups (persisted in localStorage) with hover actions,
// pinned conversations, and non-project conversations always visible together.

import { createIcon } from './icons.js';
import type { IconName } from './primitives.js';
import { createSpinner } from './spinner.js';
import { getVisibleConversations } from './stored-chat.js';
import { formatRelativeTime } from './time.js';
import { createSidebarDrag } from './sidebar-drag.js';
import { t } from '../core/i18n/index.js';
import type { AppState, Conversation, Project } from './state.js';
import type { PopoverMenuItem } from './popover.js';

/** Unassigned conversations shown before the "Lihat semua" toggle. */
export const RECENT_VISIBLE_LIMIT = 10;

export interface SidebarConversationStatus {
  label: string;
  tone: string;
  queued?: number;
}

export interface SidebarListElements {
  projectListEl: HTMLElement;
  pinnedSection: HTMLElement;
  pinnedListEl: HTMLElement;
  recentListEl: HTMLElement;
  recentMoreBtn: HTMLButtonElement;
  archiveSection?: HTMLDetailsElement | null;
  archiveListEl?: HTMLElement | null;
  archiveLabel?: HTMLElement | null;
  archiveCount?: HTMLElement | null;
  focusFallback?: () => void;
}

export interface SidebarListHandlers {
  onSelectConversation: (id: string) => void;
  onRenameConversation: (id: string, title: string) => Promise<void> | void;
  onRequestRename?: (conversation: Conversation) => void;
  onTogglePin: (id: string, pinned: boolean) => Promise<void> | void;
  onArchiveConversation: (id: string) => Promise<void> | void;
  onDeleteConversation?: (id: string, title: string) => void;
  onStopConversation?: (id: string) => void;
  onEditProject: (project: Project) => void;
  onTogglePinProject?: (id: string, pinned: boolean) => void | Promise<void>;
  onArchiveProject: (id: string) => Promise<void> | void;
  onDeleteProject?: (id: string, name: string) => void;
  onNewChatInProject?: (projectId: string) => void;
  onMoveConversation?: (conversationId: string, projectId: string) => void | Promise<void>;
  onOpenMoveDialog?: (id: string) => void;
  onOpenMenu: (opts: { anchor: HTMLElement; x?: number; y?: number; items: PopoverMenuItem[] }) => void;
  canManageConversation?: (conv: Conversation) => boolean;
  getConversationStatus?: (conv: Conversation) => SidebarConversationStatus | null;
  hasAgentBrowser?: (conv: Conversation) => boolean;
}

export type SidebarDrag = ReturnType<typeof createSidebarDrag>;

type SidebarListState = AppState & {
  archivedConversationRows?: Array<{ id: string; title: string }>;
};

/** Pulsing dot shown beside a running chat; purely decorative, the label lives on the row. */
function createPulseDot() {
  const dot = document.createElement('span');
  dot.className = 'conv-pulse-dot';
  dot.setAttribute('aria-hidden', 'true');
  return dot;
}

export const EXPANDED_PROJECTS_KEY = 'stasiunai:project-expanded';

const STATUS_ICONS: Record<string, IconName> = {
  question: 'circle-help',
  approval: 'shield',
  queued: 'clock',
  paused: 'pause',
  blocked: 'lock',
  interrupted: 'alert-triangle',
  done: 'check-circle',
};

function readExpandedProjects(): Set<string> {
  try {
    const raw = localStorage.getItem(EXPANDED_PROJECTS_KEY);
    if (!raw) return new Set();
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed)) return new Set(parsed.filter((id): id is string => typeof id === 'string'));
  } catch {
    // Ignore storage errors in restricted frames.
  }
  return new Set();
}

function saveExpandedProjects(set: Set<string>): void {
  try {
    localStorage.setItem(EXPANDED_PROJECTS_KEY, JSON.stringify([...set]));
  } catch {
    // Ignore storage errors in restricted frames.
  }
}

function emptyItem(text: string): HTMLLIElement {
  const li = document.createElement('li');
  li.className = 'conv-empty';
  li.textContent = text;
  return li;
}

function button(className: string, text = ''): HTMLButtonElement {
  const el = createUiButton({ variant: 'custom' });
  el.className = className;
  if (text) el.textContent = text;
  return el;
}

function createConversationRow(handlers: SidebarListHandlers, drag: SidebarDrag) {
  const li = document.createElement('li');
  const row = document.createElement('div');
  row.className = 'sidebar-item-row conv-row';

  const select = button('conv-item');
  const title = document.createElement('span');
  title.className = 'conv-title';

  const time = document.createElement('span');
  time.className = 'conv-time';

  const browserMark = document.createElement('span');
  browserMark.className = 'conv-browser-mark';
  browserMark.hidden = true;
  browserMark.setAttribute('aria-hidden', 'true');
  browserMark.appendChild(createIcon('globe', { size: 13 }));

  const statusMark = document.createElement('span');
  statusMark.className = 'conv-status';
  statusMark.hidden = true;
  statusMark.setAttribute('aria-hidden', 'true');
  select.append(title, time, browserMark, statusMark);

  const menu = button('item-menu-btn');
  menu.setAttribute('aria-haspopup', 'menu');
  menu.setAttribute('aria-expanded', 'false');
  menu.appendChild(createIcon('more-horizontal', { size: 15 }));

  row.append(select, menu);
  li.append(row);

  let item: Conversation | null = null;
  let busy = false;
  drag.bindSource(select, () => busy ? null : item);

  function setBusy(nextBusy: boolean) {
    busy = nextBusy;
    row.classList.toggle('is-busy', busy);
    menu.disabled = busy || (item !== null && handlers.canManageConversation?.(item) === false);
    if (busy) menu.replaceChildren(createSpinner({ size: 13 }));
    else menu.replaceChildren(createIcon('more-horizontal', { size: 15 }));
  }

  async function runAsyncAction(fn: () => Promise<void> | void) {
    if (busy) return;
    setBusy(true);
    try {
      await fn();
    } finally {
      setBusy(false);
    }
  }

  function update(next: Conversation, isActive: boolean) {
    item = next;
    row.className = [
      'sidebar-item-row conv-row',
      isActive ? 'is-active' : '',
      busy ? 'is-busy' : '',
    ].filter(Boolean).join(' ');
    if (isActive) select.setAttribute('aria-current', 'page');
    else select.removeAttribute('aria-current');

    if (title.textContent !== item.title) {
      title.textContent = item.title;
      title.title = item.title;
    }
    menu.disabled = busy || handlers.canManageConversation?.(item) === false;
    menu.setAttribute('aria-label', `Menu percakapan ${item.title}`);
    const status = handlers.getConversationStatus?.(item);
    const tone = status?.tone ?? '';
    if (statusMark.dataset.tone !== tone) {
      statusMark.dataset.tone = tone;
      statusMark.hidden = !status;
      if (status) {
        statusMark.replaceChildren(tone === 'running' ? createPulseDot()
          : createIcon(STATUS_ICONS[tone] ?? 'clock', { size: 15 }));
      }
    }
    const usingBrowser = Boolean(handlers.hasAgentBrowser?.(item));
    browserMark.hidden = !usingBrowser;
    const browserText = usingBrowser ? t('sidebar.browser_active') : '';
    browserMark.title = browserText;
    const statusText = status ? [status.label, status.queued ? `${status.queued} pesan mengantre` : ''].filter(Boolean).join(' · ') : '';
    statusMark.title = statusText;
    const ariaNotes = [statusText, browserText].filter(Boolean).join('. ');
    if (ariaNotes) select.setAttribute('aria-label', `${item.title}. ${ariaNotes}`);
    else select.removeAttribute('aria-label');

    const rel = formatRelativeTime(item.updatedAt);
    if (time.textContent !== rel) time.textContent = rel;
    // The time column is hidden for width; keep it reachable as tooltip text.
    const words: Record<string, string> = { mnt: 'minute', j: 'hour', h: 'day', bln: 'month', thn: 'year' };
    const ago = rel === 'Just now' ? 'Just now' : rel.replace(/(\S+)$/, unit => words[unit] ?? unit) + ' ago';
    const tip = [item.title, statusText, browserText, rel ? `Diperbarui ${ago}` : ''].filter(Boolean).join('\n');
    if (select.title !== tip) select.title = tip;
  }

  function editTitle() {
    if (!item) return;
    const current = item;
    if (handlers.onRequestRename) {
      handlers.onRequestRename(current);
      return;
    }
    const input = createUiTextField('text', 'conv-rename-input');
    input.value = current.title;
    input.setAttribute('aria-label', 'Ganti nama percakapan');
    select.hidden = true;
    menu.hidden = true;
    row.append(input);
    let settled = false;
    function finish(save: boolean, restoreFocus: boolean) {
      if (settled) return;
      settled = true;
      input.remove();
      select.hidden = false;
      menu.hidden = false;
      if (restoreFocus) menu.focus();
      const name = input.value.trim();
      if (save && name && name !== current.title) {
        void runAsyncAction(() => handlers.onRenameConversation(current.id, name));
      }
    }
    input.addEventListener('keydown', (event) => {
      if (event.isComposing || !['Enter', 'Escape'].includes(event.key)) return;
      event.preventDefault();
      event.stopPropagation();
      finish(event.key === 'Enter', true);
    });
    input.addEventListener('blur', () => finish(false, false));
    input.focus();
    input.select();
  }

  function openMenu(event: MouseEvent) {
    if (menu.disabled || !item) return;
    const current = item;
    const pinned = !current.pinned;
    const items: PopoverMenuItem[] = [
      ...(current.running && handlers.onStopConversation ? [{
        label: 'Hentikan agen', icon: 'square' as const,
        onSelect: () => handlers.onStopConversation?.(current.id),
      }, { separator: true }] : []),
      { label: 'Ganti nama', icon: 'pencil' as const, onSelect: editTitle },
      {
        label: current.pinned ? 'Lepas sematan' : 'Sematkan',
        icon: 'pin' as const,
        onSelect: () => void runAsyncAction(() => handlers.onTogglePin(current.id, pinned)),
      },
      ...(handlers.onOpenMoveDialog ? [{
        label: 'Pindahkan chat', icon: 'folder' as const,
        onSelect: () => handlers.onOpenMoveDialog?.(current.id),
      }] : []),
      {
        label: 'Arsipkan',
        icon: 'archive' as const,
        danger: true,
        onSelect: () => void runAsyncAction(() => handlers.onArchiveConversation(current.id)),
      },
      ...(handlers.onDeleteConversation ? [{
        label: 'Hapus',
        icon: 'trash' as const,
        danger: true,
        onSelect: () => handlers.onDeleteConversation?.(current.id, current.title),
      }] : []),
    ];
    const position = event.type === 'contextmenu' && (event.clientX || event.clientY)
      ? { x: event.clientX, y: event.clientY } : {};
    handlers.onOpenMenu({ anchor: menu, ...position, items });
  }

  select.addEventListener('click', () => {
    if (item) handlers.onSelectConversation(item.id);
  });
  menu.addEventListener('click', openMenu);
  row.addEventListener('contextmenu', (event) => {
    if ((event.target as Element | null)?.className === 'conv-rename-input') return;
    event.preventDefault();
    openMenu(event);
  });

  return { li, update };
}

/**
 * Label a "Lihat semua" toggle for a list longer than RECENT_VISIBLE_LIMIT.
 */
function setMoreToggle(btn: HTMLButtonElement, total: number, expanded: boolean) {
  btn.hidden = !total;
  if (!total) return;
  const label = expanded ? t('sidebar.show_less') : t('sidebar.see_all', { count: total });
  if (btn.textContent !== label) btn.textContent = label;
  btn.setAttribute('aria-expanded', String(expanded));
}

function createProjectGroup(
  handlers: SidebarListHandlers,
  expandedSet: Set<string>,
  onToggleCollapse: () => void,
  drag: SidebarDrag,
) {
  const li = document.createElement('li');
  li.className = 'project-group-item';

  const row = document.createElement('div');
  row.className = 'sidebar-item-row project-row';

  const select = button('project-item');
  const chevronSlot = document.createElement('span');
  chevronSlot.className = 'project-chevron-slot';
  const folderIcon = createIcon('folder', { size: 15, className: 'project-folder-icon' });
  const title = document.createElement('span');
  title.className = 'project-name';
  // Marks a project whose chat is running, so the signal stays visible while the group is collapsed.
  const activeMark = document.createElement('span');
  activeMark.className = 'project-active-mark';
  activeMark.hidden = true;
  activeMark.setAttribute('aria-hidden', 'true');
  activeMark.appendChild(createPulseDot());
  const pinMark = document.createElement('span');
  pinMark.className = 'project-pin-mark';
  pinMark.hidden = true;
  pinMark.setAttribute('role', 'img');
  pinMark.setAttribute('aria-label', 'Disematkan');
  pinMark.appendChild(createIcon('pin', { size: 11 }));
  select.append(chevronSlot, folderIcon, title, pinMark, activeMark);

  const actionsWrap = document.createElement('div');
  actionsWrap.className = 'project-row-actions';

  const addChatBtn = button('item-action-btn project-new-chat-btn');
  addChatBtn.title = 'Chat baru di proyek ini';
  addChatBtn.appendChild(createIcon('plus', { size: 14 }));

  const menu = button('item-action-btn project-menu-btn');
  menu.setAttribute('aria-haspopup', 'menu');
  menu.setAttribute('aria-expanded', 'false');
  menu.appendChild(createIcon('more-horizontal', { size: 15 }));

  actionsWrap.append(addChatBtn, menu);
  row.append(select, actionsWrap);

  const convList = document.createElement('ul');
  convList.className = 'conv-list project-conv-list';
  convList.setAttribute('role', 'list');

  const moreBtn = button('sidebar-more-btn project-more-btn');
  moreBtn.hidden = true;
  moreBtn.setAttribute('aria-expanded', 'false');
  let showAll = false;
  moreBtn.addEventListener('click', () => {
    showAll = !showAll;
    onToggleCollapse();
  });

  li.append(row, convList, moreBtn);

  let item: Project | null = null;
  let lastCollapsed: boolean | null = null;
  let busy = false;
  // Both the header row and the chat list under it accept a dropped conversation.
  drag.bindTarget(row, () => busy ? null : item, expandProject, row);
  drag.bindTarget(convList, () => busy ? null : item, expandProject, row);

  function setBusy(nextBusy: boolean) {
    busy = nextBusy;
    row.classList.toggle('is-busy', busy);
    addChatBtn.disabled = busy;
    menu.disabled = busy;
    if (busy) menu.replaceChildren(createSpinner({ size: 13 }));
    else menu.replaceChildren(createIcon('more-horizontal', { size: 15 }));
  }

  async function runBusy(action: () => Promise<void> | void) {
    setBusy(true);
    try {
      await action();
    } finally {
      setBusy(false);
    }
  }

  function update(next: Project, childNodes: HTMLElement[], hasActiveChat: boolean) {
    item = next;
    const isCollapsed = !expandedSet.has(item.id);

    if (title.textContent !== item.name) title.textContent = item.name;
    addChatBtn.setAttribute('aria-label', `Chat baru di proyek ${item.name}`);
    menu.setAttribute('aria-label', `Menu proyek ${item.name}`);
    select.setAttribute('aria-expanded', String(!isCollapsed));
    pinMark.hidden = !item.pinned;
    activeMark.hidden = !hasActiveChat;
    if (hasActiveChat) {
      select.title = `${item.name} · Ada chat yang sedang berjalan`;
      select.setAttribute('aria-label', `${item.name}, ada chat yang sedang berjalan`);
    } else {
      select.removeAttribute('title');
      select.removeAttribute('aria-label');
    }

    if (lastCollapsed !== isCollapsed) {
      lastCollapsed = isCollapsed;
      chevronSlot.replaceChildren(createIcon(isCollapsed ? 'chevron-right' : 'chevron-down', { size: 13 }));
    }

    const overflow = childNodes.length > RECENT_VISIBLE_LIMIT;
    convList.hidden = isCollapsed || !childNodes.length;
    syncList(convList, overflow && !showAll ? childNodes.slice(0, RECENT_VISIBLE_LIMIT) : childNodes, () => {});
    setMoreToggle(moreBtn, overflow ? childNodes.length : 0, showAll);
    moreBtn.hidden = isCollapsed || !overflow;
  }

  function toggleCollapse() {
    if (!item) return;
    if (expandedSet.has(item.id)) expandedSet.delete(item.id);
    else expandedSet.add(item.id);
    saveExpandedProjects(expandedSet);
    onToggleCollapse();
  }

  function openMenu(event: MouseEvent) {
    if (busy || !item) return;
    const current = item;
    const { onDeleteProject, onTogglePinProject } = handlers;
    const items: PopoverMenuItem[] = [
      { label: 'Edit proyek', icon: 'pencil' as const, onSelect: () => handlers.onEditProject(current) },
      ...(onTogglePinProject ? [{
        label: current.pinned ? 'Lepas sematan' : 'Sematkan proyek', icon: 'pin' as const,
        onSelect: () => runBusy(() => onTogglePinProject(current.id, !current.pinned)),
      }] : []),
      {
        label: 'Arsipkan proyek',
        icon: 'archive' as const,
        danger: true,
        onSelect: () => runBusy(() => handlers.onArchiveProject(current.id)),
      },
    ];
    if (onDeleteProject) {
      items.push({
        label: 'Hapus proyek…', icon: 'trash', danger: true,
        onSelect: () => onDeleteProject(current.id, current.name),
      });
    }
    const position = event.type === 'contextmenu' && (event.clientX || event.clientY)
      ? { x: event.clientX, y: event.clientY } : {};
    handlers.onOpenMenu({ anchor: menu, ...position, items });
  }

  select.addEventListener('click', toggleCollapse);

  function expandProject() {
    if (!item || expandedSet.has(item.id)) return;
    expandedSet.add(item.id);
    saveExpandedProjects(expandedSet);
    onToggleCollapse();
  }

  addChatBtn.addEventListener('click', (event) => {
    event.stopPropagation();
    if (!item || busy) return;
    expandProject();
    handlers.onNewChatInProject?.(item.id);
  });

  menu.addEventListener('click', (event) => {
    event.stopPropagation();
    openMenu(event);
  });
  row.addEventListener('contextmenu', (event) => {
    event.preventDefault();
    openMenu(event);
  });

  return { li, convList, update };
}

// Keep row nodes in place during unrelated render ticks so focus and inline edits survive.
function syncList(list: HTMLElement, nodes: Element[], focusFallback: () => void) {
  const active = document.activeElement;
  const ownedFocus = active && list.contains(active);
  const wanted = new Set(nodes);
  for (const node of [...list.children]) {
    if (!wanted.has(node)) node.remove();
  }
  nodes.forEach((node, index) => {
    if (node !== list.children[index]) list.insertBefore(node, list.children[index] ?? null);
  });
  if (ownedFocus && active !== document.activeElement) {
    if (active.isConnected && typeof (active as HTMLElement).focus === 'function') (active as HTMLElement).focus();
    else focusFallback();
  }
}

export function createSidebarLists(
  {
    projectListEl,
    pinnedSection,
    pinnedListEl,
    recentListEl,
    recentMoreBtn,
    archiveSection,
    archiveListEl,
    archiveLabel,
    archiveCount,
    focusFallback,
  }: SidebarListElements,
  handlers: SidebarListHandlers,
) {
  const projectRows = new Map<string, ReturnType<typeof createProjectGroup>>();
  let showAllRecent = false;
  const conversationRows = new WeakMap<Conversation, ReturnType<typeof createConversationRow>>();
  const expandedProjects = readExpandedProjects();
  const drag = createSidebarDrag(handlers.onMoveConversation);

  const archiveRows = new Map<string, { li: HTMLLIElement; select: HTMLButtonElement; title: HTMLSpanElement }>();
  const noArchivedChats = emptyItem('');
  const noProjects = emptyItem('');
  const noConversations = emptyItem('');
  const onlyPinned = emptyItem('');
  const loadingProjects = emptyItem('');
  const loadingChats = emptyItem('');
  for (const item of [loadingProjects, loadingChats]) {
    item.classList.add('sidebar-list-loading');
    item.setAttribute('aria-hidden', 'true');
    const line = document.createElement('span');
    line.className = 'skeleton-line';
    item.appendChild(line);
  }

  let lastState: SidebarListState | null = null;
  let lastQuery = '';

  function render(state: SidebarListState, query = lastQuery) {
    lastState = state;
    lastQuery = query;
    const search = query.trim().toLocaleLowerCase('id');
    projectListEl.setAttribute('aria-busy', String(Boolean(state.storageOpening)));
    recentListEl.setAttribute('aria-busy', String(Boolean(state.storageOpening)));
    noProjects.textContent = t('sidebar.no_projects');
    noConversations.textContent = search ? 'Tidak ada chat yang cocok.' : t('sidebar.no_conversations');
    onlyPinned.textContent = t('sidebar.all_pinned');
    if (archiveListEl) {
      const archived = state.archivedConversationRows ?? [];
      if (archiveSection) archiveSection.hidden = !archived.length;
      if (!archived.length && archiveSection?.open) archiveSection.open = false;
      if (archiveCount) {
        archiveCount.hidden = !archived.length;
        archiveCount.textContent = archived.length ? String(archived.length) : '';
      }
      const archiveIds = new Set(archived.map(conv => conv.id));
      for (const id of archiveRows.keys()) {
        if (!archiveIds.has(id)) archiveRows.delete(id);
      }
      const nodes = archived.map(conv => {
        let entry = archiveRows.get(conv.id);
        if (!entry) {
          const li = document.createElement('li');
          li.className = 'sidebar-item-row conv-row';
          const select = button('conv-item');
          const title = document.createElement('span');
          title.className = 'conv-title';
          select.append(title);
          select.addEventListener('click', () => handlers.onSelectConversation(conv.id));
          li.append(select);
          entry = { li, select, title };
          archiveRows.set(conv.id, entry);
        }
        const { li, select, title } = entry;
        title.textContent = conv.title;
        select.title = conv.title;
        const active = conv.id === state.activeConversationId;
        li.classList.toggle('is-active', active);
        if (active) select.setAttribute('aria-current', 'page');
        else select.removeAttribute('aria-current');
        return li;
      });
      noArchivedChats.textContent = t('sidebar.no_archived_chats');
      syncList(archiveListEl, nodes.length ? nodes : [noArchivedChats], () => archiveLabel?.focus());
    }
    const activeEl = document.activeElement;
    const restoreFocus = activeEl && (
      projectListEl.contains(activeEl) ||
      pinnedListEl.contains(activeEl) ||
      recentListEl.contains(activeEl)
    );

    const projectIds = new Set(state.projects.map((p) => p.id));
    for (const id of projectRows.keys()) {
      if (!projectIds.has(id)) projectRows.delete(id);
    }

    const pinned: HTMLElement[] = [];
    const recent: HTMLElement[] = [];
    const byProject = new Map<string, HTMLElement[]>();
    const activeProjectIds = new Set<string>();

    for (const conv of getVisibleConversations(state)) {
      if (!conv || search && !conv.title.toLocaleLowerCase('id').includes(search)) continue;
      let row = conversationRows.get(conv);
      if (!row) {
        row = createConversationRow(handlers, drag);
        conversationRows.set(conv, row);
      }
      row.update(conv, conv.id === state.activeConversationId);
      if (conv.projectId && projectIds.has(conv.projectId)
        && handlers.getConversationStatus?.(conv)?.tone === 'running') {
        activeProjectIds.add(conv.projectId);
      }

      if (search) {
        recent.push(row.li);
      } else if (conv.pinned) {
        pinned.push(row.li);
      } else if (conv.projectId && projectIds.has(conv.projectId)) {
        const list = byProject.get(conv.projectId) || [];
        list.push(row.li);
        byProject.set(conv.projectId, list);
      } else {
        recent.push(row.li);
      }
    }

    const projects: HTMLElement[] = state.projects.map((project) => {
      let group = projectRows.get(project.id);
      if (!group) {
        group = createProjectGroup(handlers, expandedProjects, () => {
          if (lastState) render(lastState);
        }, drag);
        projectRows.set(project.id, group);
      }
      const children = byProject.get(project.id) || [];
      group.update(project, children, activeProjectIds.has(project.id));
      return group.li;
    });

    if (!projects.length) projects.push(state.storageOpening ? loadingProjects : noProjects);
    syncList(projectListEl, projects, () => {});

    const hasProjectConvs = byProject.size > 0;
    if (!recent.length && !hasProjectConvs) {
      recent.push(state.storageOpening ? loadingChats : pinned.length ? onlyPinned : noConversations);
    }

    pinnedSection.hidden = !pinned.length;
    syncList(pinnedListEl, pinned, () => {});
    const overflow = !search && recent.length > RECENT_VISIBLE_LIMIT;
    syncList(recentListEl, overflow && !showAllRecent ? recent.slice(0, RECENT_VISIBLE_LIMIT) : recent, () => {});
    setMoreToggle(recentMoreBtn, overflow ? recent.length : 0, showAllRecent);

    if (restoreFocus && document.activeElement !== activeEl) {
      if (activeEl.isConnected && typeof (activeEl as HTMLElement).focus === 'function') (activeEl as HTMLElement).focus();
      else focusFallback?.();
    }
  }

  recentMoreBtn.addEventListener('click', () => {
    showAllRecent = !showAllRecent;
    if (lastState) render(lastState);
  });

  return render;
}
