import { createUiButton } from './primitives.js';
import { t } from '../core/i18n/index.js';
import { createIcon } from './icons.js';
import type { IconName } from './primitives.js';

export interface LauncherTool {
  id: string;
  label: string;
  icon: IconName;
  detail: string;
}

export interface LauncherArtifact {
  path: string;
  name: string;
  kind: string;
}

export interface PanelLauncherOptions {
  tools: LauncherTool[];
  openTool: (id: string) => void;
  openFile: () => void;
  openArtifact: (path: string) => void;
}

interface LauncherRow {
  button: HTMLButtonElement;
  status: HTMLSpanElement;
  title: HTMLSpanElement;
}

// Each launcher row names its own count; an unknown tool keeps its static detail.
const COUNT_LABELS: Record<string, (count: number) => string> = {
  changes: count => (count ? t('panel.count.0', { count }) : t('panel.count.1')),
  tasks: count => (count ? t('panel.count.2', { count }) : t('panel.count.3')),
  memory: count => (count ? t('panel.count.4', { count }) : t('panel.count.5')),
  apps: count => (count ? t('apps.count', { count }) : t('apps.tab_detail')),
  artifacts: count => (count ? t('panel.count.6', { count }) : t('panel.count.7')),
};

function makeRow({
  label,
  icon,
  detail,
  action,
}: {
  label: string;
  icon: IconName;
  detail?: string;
  action: () => void;
}): LauncherRow {
  const button = createUiButton({ variant: 'custom', className: 'panel-launch-row' });
  const title = document.createElement('span');
  title.className = 'panel-launch-label';
  title.textContent = label;
  const status = document.createElement('span');
  status.className = 'panel-launch-status';
  status.textContent = detail || '';
  button.append(createIcon(icon, { size: 17 }), title, status, createIcon('chevron-right', { size: 13 }));
  button.addEventListener('click', action);
  return { button, status, title };
}

export function createPanelLauncher({ tools, openTool, openFile, openArtifact }: PanelLauncherOptions) {
  const el = document.createElement('section');
  el.id = 'workspace-launcher';
  el.className = 'panel-launcher';
  el.setAttribute('aria-labelledby', 'workspace-launcher-title');

  const heading = document.createElement('h2');
  heading.id = 'workspace-launcher-title';
  heading.className = 'panel-launch-heading';
  heading.textContent = t('ui.extra.38');
  heading.tabIndex = -1;

  const list = document.createElement('div');
  list.className = 'panel-launch-tools';
  const rows = new Map<string, LauncherRow>();
  const counts = new Map<string, number>();
  let currentFolder = '~';
  for (const tool of tools) {
    const row = makeRow({ ...tool, action: () => openTool(tool.id) });
    row.button.dataset.tool = tool.id;
    rows.set(tool.id, row);
    list.appendChild(row.button);
  }
  const file = makeRow({ label: t('ui.extra.40'), icon: 'folder', detail: t('ui.extra.41'), action: openFile });
  file.button.dataset.tool = 'files';
  list.append(file.button);

  const artifacts = document.createElement('section');
  artifacts.className = 'panel-launch-artifacts';
  artifacts.hidden = true;
  const artifactHeading = document.createElement('h3');
  artifactHeading.textContent = t('ui.extra.42');
  const artifactList = document.createElement('div');
  artifactList.className = 'panel-launch-tools';
  let listedArtifacts: LauncherArtifact[] = [];
  artifacts.append(artifactHeading, artifactList);
  el.append(heading, list, artifacts);

  return {
    el,
    focus: () => heading.focus(),
    translate(nextTools: LauncherTool[]) {
      heading.textContent = t('ui.extra.38');
      artifactHeading.textContent = t('ui.extra.42');
      file.title.textContent = t('ui.extra.40');
      if (currentFolder === '~') file.status.textContent = t('ui.extra.43');
      for (const tool of nextTools) {
        const row = rows.get(tool.id);
        if (!row) continue;
        row.title.textContent = tool.label;
        const count = counts.get(tool.id);
        row.status.textContent = count !== undefined && COUNT_LABELS[tool.id]
          ? COUNT_LABELS[tool.id](count) : tool.detail;
      }
    },
    setCount(id: string, count: number) {
      counts.set(id, count);
      const status = rows.get(id)?.status;
      const format = COUNT_LABELS[id];
      if (!status || !format) return;
      status.textContent = format(count);
    },
    setToolVisibility(visible: (id: string) => boolean) {
      for (const [id, row] of rows) row.button.hidden = !visible(id);
      file.button.hidden = !visible('files');
    },
    setFolder(cwd: string) {
      currentFolder = cwd;
      file.status.textContent = cwd === '~' ? t('ui.extra.43') : cwd.replace(/\/+$/, '').split('/').pop() || cwd;
      file.button.title = cwd;
    },
    setArtifacts(items: LauncherArtifact[]) {
      if (items.length === listedArtifacts.length && items.every((item, index) => {
        const listed = listedArtifacts[index];
        return item.path === listed.path && item.name === listed.name && item.kind === listed.kind;
      })) return;
      listedArtifacts = items;
      const frag = document.createDocumentFragment();
      for (const item of items) {
        const row = makeRow({
          label: item.name,
          icon: 'file',
          detail: item.kind.toUpperCase(),
          action: () => openArtifact(item.path),
        });
        row.button.title = item.path;
        frag.appendChild(row.button);
      }
      artifacts.hidden = !items.length;
      artifactList.replaceChildren(frag);
    },
  };
}
