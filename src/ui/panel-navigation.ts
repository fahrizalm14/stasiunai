import { createUiButton } from './primitives.js';
import { onLocaleChange, t } from '../core/i18n/index.js';
import { createIcon } from './icons.js';
import type { IconName } from './primitives.js';
import { createPanelLauncher, type LauncherArtifact, type LauncherTool } from './panel-launcher.js';
import { createPopover } from './popover.js';

export interface PanelTabState {
  active?: string;
  opened?: string[];
  lastActive?: string;
}

export interface PanelNavigationOptions {
  shell: HTMLElement;
  active: string;
  opened: string[];
  onSelect: (active: string, opened: string[], persist: boolean) => void;
  onClosePanel: () => void;
  openFile: () => void;
  openArtifact: (path: string) => void;
  pullRequests?: HTMLElement;
}

interface ToolRefs {
  wrapper: HTMLDivElement;
  button: HTMLButtonElement;
  badge: HTMLSpanElement;
  pane: HTMLDivElement;
  view: HTMLDivElement;
  label: HTMLSpanElement;
  closeTab: HTMLButtonElement;
}

const toolsForLocale = (): LauncherTool[] => [
  { id: 'changes', label: t('ui.extra.24'), icon: 'git-diff', detail: 'Status Git' },
  { id: 'apps', label: t('apps.tab'), icon: 'plug', detail: t('apps.tab_detail') },
  { id: 'graph', label: 'Git Graph', icon: 'git-branch', detail: t('ui.extra.25') },
  { id: 'issues', label: 'Issue', icon: 'circle-dot', detail: t('panel.issues.detail') },
  { id: 'plan', label: t('ui.extra.26'), icon: 'list-checks', detail: t('ui.extra.27') },
  { id: 'tasks', label: 'Background Task', icon: 'cpu', detail: t('ui.extra.28') },
  { id: 'terminal', label: 'Terminal', icon: 'terminal', detail: t('ui.extra.29') },
  { id: 'artifacts', label: t('ui.extra.30'), icon: 'layers', detail: t('ui.extra.31') },
  { id: 'devices', label: 'Perangkat', icon: 'monitor', detail: 'Emulator Android dan HP USB' },
  { id: 'browser', label: t('ui.extra.39'), icon: 'globe', detail: t('panel.browser.detail') },
  { id: 'memory', label: t('ui.extra.32'), icon: 'sparkle', detail: t('ui.extra.33') },
  { id: 'side', label: 'Side chat', icon: 'message', detail: t('ui.extra.34') },
];

function iconButton(label: string, icon: IconName, className: string): HTMLButtonElement {
  const button = createUiButton({ variant: 'custom' });
  button.className = className;
  button.title = label;
  button.setAttribute('aria-label', label);
  button.appendChild(createIcon(icon, { size: 15 }));
  return button;
}

export function createPanelNavigation({
  shell,
  active,
  opened,
  onSelect,
  onClosePanel,
  openFile,
  openArtifact,
  pullRequests,
}: PanelNavigationOptions) {
  const TOOLS = toolsForLocale();
  const folderTools = new Set(['changes', 'graph', 'issues', 'terminal', 'files']);
  let freeChat = false;
  const visible = (id: string) => !freeChat || !folderTools.has(id);
  const head = document.createElement('div');
  head.className = 'right-panel-head';
  const tabBar = document.createElement('div');
  tabBar.className = 'right-panel-tabs';
  tabBar.setAttribute('role', 'tablist');
  tabBar.setAttribute('aria-label', t('ui.extra.35'));

  const menu = createPopover(shell, { restoreFocusOnDismiss: true });
  menu.panel.id = 'workspace-tools-menu';
  const menuButton = iconButton(t('ui.extra.36'), 'list', 'panel-nav-btn panel-tools-btn');
  menuButton.id = 'workspace-tools-button';
  menu.panel.setAttribute('aria-labelledby', menuButton.id);
  menuButton.setAttribute('aria-haspopup', 'menu');
  menuButton.setAttribute('aria-controls', menu.panel.id);
  menuButton.setAttribute('aria-expanded', 'false');
  menuButton.addEventListener('click', () => {
    menu.openMenu({
      anchor: menuButton,
      items: [
        ...toolsForLocale().filter(tool => visible(tool.id)).map(({ id, label, icon }) => ({
          label, icon, role: 'menuitemradio' as const, checked: active === id,
          onSelect: () => {
            if (active !== id) select(id, { focus: true });
          },
        })),
        ...(!freeChat ? [
          { separator: true as const },
          { label: t('ui.extra.40'), icon: 'folder' as const, onSelect: openFile },
        ] : []),
      ],
    });
  });
  const appsButton = iconButton(t('apps.tab_detail'), 'plug', 'panel-nav-btn panel-apps-btn');
  appsButton.setAttribute('aria-controls', 'workspace-pane-apps');
  appsButton.addEventListener('click', () => select('apps', { focus: true }));
  const close = iconButton(t('ui.extra.37'), 'x', 'right-panel-close');
  close.addEventListener('click', onClosePanel);
  head.append(tabBar, menuButton, appsButton, close);

  const body = document.createElement('div');
  body.className = 'right-panel-body';
  const fileError = document.createElement('p');
  fileError.className = 'panel-status-msg is-error';
  fileError.setAttribute('role', 'status');
  fileError.hidden = true;
  body.appendChild(fileError);
  function showFileError(message: string): void {
    fileError.textContent = message;
    fileError.hidden = !message;
  }
  const refs = new Map<string, ToolRefs>();
  const valid = (id: string): boolean => visible(id) && refs.has(id);
  const launcher = createPanelLauncher({
    tools: TOOLS,
    openTool: id => select(id, { focus: true }),
    openFile,
    openArtifact: path => { select('artifacts'); openArtifact(path); },
  });
  if (pullRequests) launcher.el.append(pullRequests);
  body.appendChild(launcher.el);

  for (const tool of TOOLS) {
    const wrapper = document.createElement('div');
    wrapper.className = 'panel-tab-item';
    wrapper.setAttribute('role', 'presentation');
    const button = createUiButton({ variant: 'custom' });
    button.id = 'workspace-tab-' + tool.id;
    button.className = 'panel-tab-btn';
    button.dataset.tab = tool.id;
    button.title = tool.label;
    button.setAttribute('role', 'tab');
    button.setAttribute('aria-controls', 'workspace-pane-' + tool.id);
    const label = document.createElement('span');
    label.className = 'panel-tab-label';
    label.textContent = tool.label;
    const badge = document.createElement('span');
    badge.className = 'panel-tab-badge';
    badge.hidden = true;
    button.append(createIcon(tool.icon, { size: 14 }), label, badge);
    button.addEventListener('click', () => select(tool.id));

    const closeTab = iconButton(t('panel.close_tab', { name: tool.label }), 'x', 'panel-tab-close');
    closeTab.addEventListener('click', () => remove(tool.id));
    wrapper.append(button, closeTab);

    const pane = document.createElement('div');
    const view = document.createElement('div');
    pane.id = 'workspace-pane-' + tool.id;
    pane.className = 'panel-tab-pane';
    pane.setAttribute('role', 'tabpanel');
    pane.setAttribute('aria-labelledby', button.id);
    pane.tabIndex = 0;
    pane.appendChild(view);
    body.appendChild(pane);
    refs.set(tool.id, { wrapper, button, badge, pane, view, label, closeTab });

    button.addEventListener('keydown', event => {
      if (event.key === 'Delete') {
        event.preventDefault();
        remove(tool.id);
        return;
      }
      const index = opened.indexOf(tool.id);
      const next = ({
        ArrowLeft: (index + opened.length - 1) % opened.length,
        ArrowRight: (index + 1) % opened.length,
        Home: 0,
        End: opened.length - 1,
      } as Record<string, number>)[event.key];
      if (next === undefined) return;
      event.preventDefault();
      select(opened[next], { focus: true });
    });
  }

  opened = [...new Set(opened.filter(valid))];
  active = valid(active) ? active : '';
  if (active && !opened.includes(active)) opened.push(active);
  let lastActive = active || opened.at(-1) || '';
  for (const id of opened) {
    const ref = refs.get(id);
    if (ref) tabBar.appendChild(ref.wrapper);
  }

  function render(): void {
    tabBar.hidden = !opened.length;
    launcher.el.hidden = !!active;
    for (const [id, ref] of refs) {
      const selected = active === id;
      ref.button.setAttribute('aria-selected', String(selected));
      ref.button.tabIndex = selected || (!active && id === lastActive) ? 0 : -1;
      ref.wrapper.classList.toggle('is-active', selected);
      ref.pane.hidden = !selected;
    }
    const activeButton = refs.get(active)?.button;
    activeButton?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  }

  function select(id: string, { focus = false, persist = true } = {}): void {
    if (id !== '' && !valid(id)) return;
    menu.close();
    const ref = id ? refs.get(id) : undefined;
    if (id && ref && !opened.includes(id)) {
      opened.push(id);
      tabBar.appendChild(ref.wrapper);
    }
    if (id) lastActive = id;
    active = id;
    render();
    if (focus) {
      if (ref) ref.button.focus();
      else launcher.focus();
    }
    onSelect(active, opened, persist);
  }

  function remove(id: string): void {
    const index = opened.indexOf(id);
    if (index === -1) return;
    opened.splice(index, 1);
    refs.get(id)?.wrapper.remove();
    const neighbor = opened[index] ?? opened[index - 1] ?? '';
    if (lastActive === id) lastActive = neighbor;
    select(active === id ? neighbor : active, { focus: true });
  }

  body.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || active || !lastActive) return;
    event.preventDefault();
    select(lastActive, { focus: true });
  });
  render();

  onLocaleChange(() => {
    tabBar.setAttribute('aria-label', t('ui.extra.35'));
    menu.close(true);
    for (const [button, key] of [[menuButton, 'ui.extra.36'], [appsButton, 'apps.tab_detail'], [close, 'ui.extra.37']] as [HTMLButtonElement, string][]) {
      button.title = t(key);
      button.setAttribute('aria-label', t(key));
    }
    const tools = toolsForLocale();
    for (const tool of tools) {
      const ref = refs.get(tool.id);
      if (!ref) continue;
      ref.label.textContent = tool.label;
      ref.button.title = tool.label;
      const closeLabel = t('panel.close_tab', { name: tool.label });
      ref.closeTab.title = closeLabel;
      ref.closeTab.setAttribute('aria-label', closeLabel);
    }
    launcher.translate(tools);
  });

  function setCount(id: string, count: number): void {
    const badge = refs.get(id)?.badge;
    if (badge) {
      badge.textContent = count ? String(count) : '';
      badge.hidden = !count;
    }
    launcher.setCount(id, count);
  }

  return {
    head,
    body,
    select,
    getTabs: () => ({ active, opened: [...opened], lastActive }),
    restoreTabs(tabs: PanelTabState, free = false): void {
      freeChat = free;
      launcher.setToolVisibility(visible);
      if (pullRequests) pullRequests.hidden = free;
      menu.close();
      opened = [...new Set((tabs.opened ?? []).filter(valid))];
      active = [tabs.active, tabs.lastActive].find((id): id is string => Boolean(id) && opened.includes(id as string)) ?? opened.at(-1) ?? '';
      lastActive = active;
      tabBar.replaceChildren(...opened.flatMap(id => {
        const ref = refs.get(id);
        return ref ? [ref.wrapper] : [];
      }));
      render();
    },
    getActive: () => active,
    closeMenu: menu.close,
    getView: (id: string): HTMLDivElement => {
      const ref = refs.get(id);
      if (!ref) throw new Error(`Unknown panel tab: ${id}`);
      return ref.view;
    },
    setFolder(cwd: string): void {
      launcher.setFolder(cwd);
      showFileError('');
    },
    showFileError,
    setArtifacts(items: LauncherArtifact[]): void {
      launcher.setArtifacts(items);
      setCount('artifacts', items.length);
    },
    setCount,
  };
}
