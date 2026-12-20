import { onLocaleChange, t } from '../core/i18n/index.js';
import { createIcon } from './icons.js';
import { createPanelLauncher } from './panel-launcher.js';

const toolsForLocale = () => [
  { id: 'changes', label: t('ui.extra.24'), icon: 'git-diff', detail: 'Status Git' },
  { id: 'graph', label: 'Git Graph', icon: 'git-branch', detail: t('ui.extra.25') },
  { id: 'plan', label: t('ui.extra.26'), icon: 'list-checks', detail: t('ui.extra.27') },
  { id: 'tasks', label: 'Background Task', icon: 'cpu', detail: t('ui.extra.28') },
  { id: 'terminal', label: 'Terminal', icon: 'terminal', detail: t('ui.extra.29') },
  { id: 'artifacts', label: t('ui.extra.30'), icon: 'layers', detail: t('ui.extra.31') },
  { id: 'memory', label: t('ui.extra.32'), icon: 'sparkle', detail: t('ui.extra.33') },
  { id: 'side', label: 'Side chat', icon: 'message', detail: t('ui.extra.34') },
];

function iconButton(label, icon, className) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = className;
  button.title = label;
  button.setAttribute('aria-label', label);
  button.appendChild(createIcon(icon, { size: 15 }));
  return button;
}

export function createPanelNavigation({ active, opened, onSelect, onClosePanel, openFile, openWeb, openArtifact }) {
  const TOOLS = toolsForLocale();
  const head = document.createElement('div');
  head.className = 'right-panel-head';
  const tabBar = document.createElement('div');
  tabBar.className = 'right-panel-tabs';
  tabBar.setAttribute('role', 'tablist');
  tabBar.setAttribute('aria-label', t('ui.extra.35'));

  const add = iconButton(t('ui.extra.36'), 'plus', 'panel-nav-btn panel-launch-btn');
  add.setAttribute('aria-controls', 'workspace-launcher');
  add.addEventListener('click', () => {
    if (!active && opened.length) select(lastActive);
    else select('', { focus: true });
  });
  const close = iconButton(t('ui.extra.37'), 'x', 'right-panel-close');
  close.addEventListener('click', onClosePanel);
  head.append(tabBar, add, close);

  const body = document.createElement('div');
  body.className = 'right-panel-body';
  const refs = new Map();
  const valid = id => refs.has(id);
  const launcher = createPanelLauncher({
    tools: TOOLS,
    openTool: id => select(id, { focus: true }),
    openFile,
    openWeb: () => { select('artifacts'); openWeb(); },
    openArtifact: path => { select('artifacts'); openArtifact(path); },
  });
  body.appendChild(launcher.el);

  for (const tool of TOOLS) {
    const wrapper = document.createElement('div');
    wrapper.className = 'panel-tab-item';
    wrapper.setAttribute('role', 'presentation');
    const button = document.createElement('button');
    button.type = 'button';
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
      const next = {
        ArrowLeft: (index + opened.length - 1) % opened.length,
        ArrowRight: (index + 1) % opened.length,
        Home: 0,
        End: opened.length - 1,
      }[event.key];
      if (next === undefined) return;
      event.preventDefault();
      select(opened[next], { focus: true });
    });
  }

  opened = [...new Set(opened.filter(valid))];
  active = valid(active) ? active : '';
  if (active && !opened.includes(active)) opened.push(active);
  let lastActive = active || opened.at(-1);
  for (const id of opened) tabBar.appendChild(refs.get(id).wrapper);

  function render() {
    tabBar.hidden = !opened.length;
    launcher.el.hidden = !!active;
    add.setAttribute('aria-expanded', String(!active));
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

  function select(id, { focus = false, persist = true } = {}) {
    if (id !== '' && !valid(id)) return;
    if (id && !opened.includes(id)) {
      opened.push(id);
      tabBar.appendChild(refs.get(id).wrapper);
    }
    if (id) lastActive = id;
    active = id;
    render();
    if (focus) {
      if (id) refs.get(id).button.focus();
      else launcher.focus();
    }
    onSelect(active, opened, persist);
  }

  function remove(id) {
    const index = opened.indexOf(id);
    opened.splice(index, 1);
    refs.get(id).wrapper.remove();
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
    for (const [button, key] of [[add, 'ui.extra.36'], [close, 'ui.extra.37']]) {
      button.title = t(key);
      button.setAttribute('aria-label', t(key));
    }
    const tools = toolsForLocale();
    for (const tool of tools) {
      const ref = refs.get(tool.id);
      ref.label.textContent = tool.label;
      ref.button.title = tool.label;
      const closeLabel = t('panel.close_tab', { name: tool.label });
      ref.closeTab.title = closeLabel;
      ref.closeTab.setAttribute('aria-label', closeLabel);
    }
    launcher.translate(tools);
  });

  function setCount(id, count) {
    const badge = refs.get(id).badge;
    badge.textContent = count ? String(count) : '';
    badge.hidden = !count;
    launcher.setCount(id, count);
  }

  return {
    head,
    body,
    select,
    getTabs: () => ({ active, opened: [...opened], lastActive }),
    restoreTabs(tabs) {
      opened = [...new Set((tabs.opened ?? []).filter(valid))];
      active = opened.includes(tabs.active) ? tabs.active : '';
      lastActive = opened.includes(tabs.lastActive) ? tabs.lastActive : active || opened.at(-1);
      tabBar.replaceChildren(...opened.map(id => refs.get(id).wrapper));
      render();
    },
    getActive: () => active,
    getView: id => refs.get(id).view,
    setFolder: launcher.setFolder,
    showFileError: launcher.setError,
    setArtifacts(items) {
      launcher.setArtifacts(items);
      setCount('artifacts', items.length);
    },
    setCount,
  };
}
