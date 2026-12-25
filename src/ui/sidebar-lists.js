// Sidebar lists: collapsible project groups (persisted in localStorage) with hover actions,
// pinned conversations, and non-project conversations always visible together.

import { createIcon } from './icons.js';
import { createSpinner } from './spinner.js';
import { getVisibleConversations } from './stored-chat.js';
import { formatRelativeTime } from './time.js';
import { createSidebarDrag } from './sidebar-drag.js';
import { t } from '../core/i18n/index.js';

/** Unassigned conversations shown before the "Lihat semua" toggle. */
export const RECENT_VISIBLE_LIMIT = 10;

/** Pulsing dot shown beside a running chat; purely decorative, the label lives on the row. */
function createPulseDot() {
  const dot = document.createElement('span');
  dot.className = 'conv-pulse-dot';
  dot.setAttribute('aria-hidden', 'true');
  return dot;
}

export const EXPANDED_PROJECTS_KEY = 'stasiunai:project-expanded';

const STATUS_ICONS = {
  question: 'circle-help',
  approval: 'shield',
  queued: 'clock',
  paused: 'pause',
  blocked: 'lock',
  interrupted: 'alert-triangle',
};

function readExpandedProjects() {
  try {
    const raw = localStorage.getItem(EXPANDED_PROJECTS_KEY);
    if (!raw) return new Set();
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) return new Set(parsed.filter((id) => typeof id === 'string'));
  } catch {
    // Ignore storage errors in restricted frames.
  }
  return new Set();
}

/** @param {Set<string>} set */
function saveExpandedProjects(set) {
  try {
    localStorage.setItem(EXPANDED_PROJECTS_KEY, JSON.stringify([...set]));
  } catch {
    // Ignore storage errors in restricted frames.
  }
}

function emptyItem(text) {
  const li = document.createElement('li');
  li.className = 'conv-empty';
  li.textContent = text;
  return li;
}

function button(className, text = '') {
  const el = document.createElement('button');
  el.type = 'button';
  el.className = className;
  if (text) el.textContent = text;
  return el;
}

function createConversationRow(handlers, drag) {
  const li = document.createElement('li');
  const row = document.createElement('div');
  row.className = 'sidebar-item-row conv-row';

  const select = button('conv-item');
  const title = document.createElement('span');
  title.className = 'conv-title';

  const time = document.createElement('span');
  time.className = 'conv-time';

  const statusMark = document.createElement('span');
  statusMark.className = 'conv-status';
  statusMark.hidden = true;
  statusMark.setAttribute('aria-hidden', 'true');
  select.append(title, time, statusMark);

  const menu = button('item-menu-btn');
  menu.setAttribute('aria-haspopup', 'menu');
  menu.setAttribute('aria-expanded', 'false');
  menu.appendChild(createIcon('more-horizontal', { size: 15 }));

  row.append(select, menu);
  li.append(row);

  let item;
  let busy = false;
  drag.bindSource(select, () => busy ? null : item);

  function setBusy(nextBusy) {
    busy = nextBusy;
    row.classList.toggle('is-busy', busy);
    menu.disabled = busy;
    if (busy) menu.replaceChildren(createSpinner({ size: 13 }));
    else menu.replaceChildren(createIcon('more-horizontal', { size: 15 }));
  }

  async function runAsyncAction(fn) {
    if (busy) return;
    setBusy(true);
    try {
      await fn();
    } finally {
      setBusy(false);
    }
  }

  function update(next, isActive) {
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
    menu.setAttribute('aria-label', `Menu percakapan ${item.title}`);
    const status = handlers.getConversationStatus?.(item);
    const tone = status?.tone ?? '';
    if (statusMark.dataset.tone !== tone) {
      statusMark.dataset.tone = tone;
      statusMark.hidden = !status;
      if (status) {
        statusMark.replaceChildren(tone === 'running' ? createPulseDot()
          : createIcon(STATUS_ICONS[tone], { size: 15 }));
      }
    }
    const statusText = status ? [status.label, status.queued ? `${status.queued} pesan mengantre` : ''].filter(Boolean).join(' · ') : '';
    statusMark.title = statusText;
    if (statusText) select.setAttribute('aria-label', `${item.title}. ${statusText}`);
    else select.removeAttribute('aria-label');

    const rel = formatRelativeTime(item.updatedAt);
    if (time.textContent !== rel) time.textContent = rel;
    // The time column is hidden for width; keep it reachable as tooltip text.
    const words = { mnt: 'minute', j: 'hour', h: 'day', bln: 'month', thn: 'year' };
    const ago = rel === 'Just now' ? 'Just now' : rel.replace(/(\S+)$/, unit => words[unit] ?? unit) + ' ago';
    const tip = [item.title, statusText, rel ? `Diperbarui ${ago}` : ''].filter(Boolean).join('\n');
    if (select.title !== tip) select.title = tip;
  }

  function editTitle() {
    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'conv-rename-input';
    input.value = item.title;
    input.setAttribute('aria-label', 'Ganti nama percakapan');
    select.hidden = true;
    menu.hidden = true;
    row.append(input);
    let settled = false;
    function finish(save, restoreFocus) {
      if (settled) return;
      settled = true;
      input.remove();
      select.hidden = false;
      menu.hidden = false;
      if (restoreFocus) menu.focus();
      const name = input.value.trim();
      if (save && name && name !== item.title) {
        void runAsyncAction(() => handlers.onRenameConversation(item.id, name));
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

  function openMenu(event) {
    if (busy) return;
    const items = [
      ...(item.running && handlers.onStopConversation ? [{
        label: 'Hentikan agen', icon: /** @type {const} */ ('square'),
        onSelect: () => handlers.onStopConversation?.(item.id),
      }, { separator: true }] : []),
      { label: 'Ganti nama', icon: /** @type {const} */ ('pencil'), onSelect: editTitle },
      {
        label: item.pinned ? 'Lepas sematan' : 'Sematkan',
        icon: /** @type {const} */ ('pin'),
        onSelect: () => void runAsyncAction(() => handlers.onTogglePin(item.id)),
      },
      {
        label: 'Arsipkan',
        icon: /** @type {const} */ ('archive'),
        danger: true,
        onSelect: () => void runAsyncAction(() => handlers.onArchiveConversation(item.id)),
      },
      {
        label: 'Hapus',
        icon: /** @type {const} */ ('trash'),
        danger: true,
        onSelect: () => handlers.onDeleteConversation?.(item.id, item.title),
      },
    ];
    const position = event.type === 'contextmenu' && (event.clientX || event.clientY)
      ? { x: event.clientX, y: event.clientY } : {};
    handlers.onOpenMenu({ anchor: menu, ...position, items });
  }

  select.addEventListener('click', () => handlers.onSelectConversation(item.id));
  menu.addEventListener('click', openMenu);
  row.addEventListener('contextmenu', (event) => {
    if (/** @type {any} */ (event.target).className === 'conv-rename-input') return;
    event.preventDefault();
    openMenu(event);
  });

  return { li, update };
}

/**
 * Label a "Lihat semua" toggle for a list longer than RECENT_VISIBLE_LIMIT.
 * @param {HTMLButtonElement} btn
 * @param {number} total conversations in the list; 0 hides the toggle
 * @param {boolean} expanded
 */
function setMoreToggle(btn, total, expanded) {
  btn.hidden = !total;
  if (!total) return;
  const label = expanded ? t('sidebar.show_less') : t('sidebar.see_all', { count: total });
  if (btn.textContent !== label) btn.textContent = label;
  btn.setAttribute('aria-expanded', String(expanded));
}

function createProjectGroup(handlers, expandedSet, onToggleCollapse, drag) {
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
  select.append(chevronSlot, folderIcon, title);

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

  let item;
  let lastCollapsed = null;
  let busy = false;
  // Both the header row and the chat list under it accept a dropped conversation.
  drag.bindTarget(row, () => busy ? null : item, expandProject, row);
  drag.bindTarget(convList, () => busy ? null : item, expandProject, row);

  function setBusy(nextBusy) {
    busy = nextBusy;
    row.classList.toggle('is-busy', busy);
    addChatBtn.disabled = busy;
    menu.disabled = busy;
    if (busy) menu.replaceChildren(createSpinner({ size: 13 }));
    else menu.replaceChildren(createIcon('more-horizontal', { size: 15 }));
  }

  function update(next, childNodes) {
    item = next;
    const isCollapsed = !expandedSet.has(item.id);

    if (title.textContent !== item.name) title.textContent = item.name;
    addChatBtn.setAttribute('aria-label', `Chat baru di proyek ${item.name}`);
    menu.setAttribute('aria-label', `Menu proyek ${item.name}`);
    select.setAttribute('aria-expanded', String(!isCollapsed));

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

  function openMenu(event) {
    if (busy) return;
    const items = [
      { label: 'Edit proyek', icon: /** @type {const} */ ('pencil'), onSelect: () => handlers.onEditProject(item) },
      {
        label: 'Arsipkan proyek',
        icon: /** @type {const} */ ('archive'),
        danger: true,
        onSelect: async () => {
          setBusy(true);
          try {
            await handlers.onArchiveProject(item.id);
          } finally {
            setBusy(false);
          }
        },
      },
    ];
    const position = event.type === 'contextmenu' && (event.clientX || event.clientY)
      ? { x: event.clientX, y: event.clientY } : {};
    handlers.onOpenMenu({ anchor: menu, ...position, items });
  }

  select.addEventListener('click', toggleCollapse);

  function expandProject() {
    if (expandedSet.has(item.id)) return;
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
function syncList(list, nodes, focusFallback) {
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
    if (active.isConnected) /** @type {HTMLElement} */ (active).focus();
    else focusFallback();
  }
}

export function createSidebarLists({ projectListEl, pinnedSection, pinnedListEl, recentListEl, recentMoreBtn, archiveSection, archiveListEl, archiveLabel, archiveCount, focusFallback }, handlers) {
  const projectRows = new Map();
  let showAllRecent = false;
  const conversationRows = new WeakMap();
  const expandedProjects = readExpandedProjects();
  const drag = createSidebarDrag(handlers.onMoveConversation);

  const archiveRows = new Map();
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

  let lastState = null;

  function render(state) {
    lastState = state;
    projectListEl.setAttribute('aria-busy', String(state.storageOpening));
    recentListEl.setAttribute('aria-busy', String(state.storageOpening));
    noProjects.textContent = t('sidebar.no_projects');
    noConversations.textContent = t('sidebar.no_conversations');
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
        if (!archiveRows.has(conv.id)) {
          const li = document.createElement('li');
          li.className = 'sidebar-item-row conv-row';
          const select = button('conv-item');
          const title = document.createElement('span');
          title.className = 'conv-title';
          select.append(title);
          select.addEventListener('click', () => handlers.onSelectConversation(conv.id));
          li.append(select);
          archiveRows.set(conv.id, { li, select, title });
        }
        const { li, select, title } = archiveRows.get(conv.id);
        title.textContent = conv.title;
        select.title = conv.title;
        const active = conv.id === state.activeConversationId;
        li.classList.toggle('is-active', active);
        if (active) select.setAttribute('aria-current', 'page');
        else select.removeAttribute('aria-current');
        return li;
      });
      noArchivedChats.textContent = t('sidebar.no_archived_chats');
      syncList(archiveListEl, nodes.length ? nodes : [noArchivedChats], () => archiveLabel.focus());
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

    const pinned = [];
    const recent = [];
    /** @type {Map<string, HTMLElement[]>} */
    const byProject = new Map();

    for (const conv of getVisibleConversations(state)) {
      if (!conversationRows.has(conv)) conversationRows.set(conv, createConversationRow(handlers, drag));
      const row = conversationRows.get(conv);
      row.update(conv, conv.id === state.activeConversationId);

      if (conv.pinned) {
        pinned.push(row.li);
      } else if (conv.projectId && projectIds.has(conv.projectId)) {
        const list = byProject.get(conv.projectId) || [];
        list.push(row.li);
        byProject.set(conv.projectId, list);
      } else {
        recent.push(row.li);
      }
    }

    const projects = state.projects.map((project) => {
      if (!projectRows.has(project.id)) {
        projectRows.set(project.id, createProjectGroup(handlers, expandedProjects, () => {
          if (lastState) render(lastState);
        }, drag));
      }
      const group = projectRows.get(project.id);
      const children = byProject.get(project.id) || [];
      group.update(project, children);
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
    const overflow = recent.length > RECENT_VISIBLE_LIMIT;
    syncList(recentListEl, overflow && !showAllRecent ? recent.slice(0, RECENT_VISIBLE_LIMIT) : recent, () => {});
    setMoreToggle(recentMoreBtn, overflow ? recent.length : 0, showAllRecent);

    if (restoreFocus && document.activeElement !== activeEl) {
      if (activeEl.isConnected) /** @type {HTMLElement} */ (activeEl).focus();
      else focusFallback?.();
    }
  }

  recentMoreBtn.addEventListener('click', () => {
    showAllRecent = !showAllRecent;
    if (lastState) render(lastState);
  });

  return render;
}
