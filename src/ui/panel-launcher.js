import { t } from '../core/i18n/index.js';
import { createIcon } from './icons.js';

// Each launcher row names its own count; an unknown tool keeps its static detail.
const COUNT_LABELS = {
  changes: count => (count ? t('panel.count.0', { count }) : t('panel.count.1')),
  tasks: count => (count ? t('panel.count.2', { count }) : t('panel.count.3')),
  memory: count => (count ? t('panel.count.4', { count }) : t('panel.count.5')),
  artifacts: count => (count ? t('panel.count.6', { count }) : t('panel.count.7')),
};

function makeRow({ label, icon, detail, action }) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'panel-launch-row';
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

export function createPanelLauncher({ tools, openTool, openWeb, openFile, openArtifact }) {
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
  const rows = new Map();
  const counts = new Map();
  let currentFolder = '~';
  for (const tool of tools) {
    const row = makeRow({ ...tool, action: () => openTool(tool.id) });
    row.button.dataset.tool = tool.id;
    rows.set(tool.id, row);
    list.appendChild(row.button);
  }
  const web = makeRow({ label: t('ui.extra.39'), icon: 'globe', detail: 'Localhost', action: openWeb });
  const file = makeRow({ label: t('ui.extra.40'), icon: 'folder', detail: t('ui.extra.41'), action: openFile });
  file.button.dataset.tool = 'files';
  list.append(web.button, file.button);

  const error = document.createElement('p');
  error.className = 'panel-status-msg is-error';
  error.setAttribute('role', 'status');
  error.hidden = true;

  const artifacts = document.createElement('section');
  artifacts.className = 'panel-launch-artifacts';
  artifacts.hidden = true;
  const artifactHeading = document.createElement('h3');
  artifactHeading.textContent = t('ui.extra.42');
  const artifactList = document.createElement('div');
  artifactList.className = 'panel-launch-tools';
  let listedArtifacts = [];
  artifacts.append(artifactHeading, artifactList);
  el.append(heading, list, error, artifacts);

  return {
    el,
    focus: () => heading.focus(),
    translate(tools) {
      heading.textContent = t('ui.extra.38');
      artifactHeading.textContent = t('ui.extra.42');
      web.title.textContent = t('ui.extra.39');
      file.title.textContent = t('ui.extra.40');
      if (currentFolder === '~') file.status.textContent = t('ui.extra.43');
      for (const tool of tools) {
        const row = rows.get(tool.id);
        row.title.textContent = tool.label;
        row.status.textContent = counts.has(tool.id) && COUNT_LABELS[tool.id]
          ? COUNT_LABELS[tool.id](counts.get(tool.id)) : tool.detail;
      }
    },
    setCount(id, count) {
      counts.set(id, count);
      const status = rows.get(id)?.status;
      const format = COUNT_LABELS[id];
      if (!status || !format) return;
      status.textContent = format(count);
    },
    setFolder(cwd) {
      currentFolder = cwd;
      file.status.textContent = cwd === '~' ? t('ui.extra.43') : cwd.replace(/\/+$/, '').split('/').pop() || cwd;
      file.button.title = cwd;
      error.hidden = true;
    },
    setError(message) {
      error.textContent = message;
      error.hidden = !message;
    },
    setArtifacts(items) {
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
