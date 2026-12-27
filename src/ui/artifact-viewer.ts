import { createUiButton, createUiSelect } from './primitives.js';
import { createExpandablePane } from './expandable-pane.js';
import { createIcon } from './icons.js';

function viewerButton(icon: string, label: string, className = '') {
  const button = createUiButton({ variant: 'custom' });
  button.className = 'panel-icon-btn ' + className;
  button.title = label;
  button.setAttribute('aria-label', label);
  button.appendChild(createIcon(icon, { size: 16 }));
  return button;
}

export function createArtifactViewer() {
  const pane = document.createElement('dialog');
  pane.className = 'artifact-preview-pane';
  pane.setAttribute('aria-labelledby', 'artifact-preview-title');
  pane.hidden = true;

  const header = document.createElement('div');
  header.className = 'artifact-preview-header';
  const title = document.createElement('span');
  title.id = 'artifact-preview-title';
  title.className = 'artifact-preview-title';
  const controls = document.createElement('div');
  controls.className = 'artifact-preview-controls';

  const versionSelect = createUiSelect({
    className: 'artifact-version-select', options: [], ariaLabel: 'Pilih versi artefak',
  });
  versionSelect.el.hidden = true;

  const openAppBtn = viewerButton('external-link', 'Buka di aplikasi bawaan');
  const finderBtn = viewerButton('folder-open', 'Tampilkan di Finder');
  const resizeBtn = viewerButton('maximize', 'Perbesar pratinjau', 'artifact-resize-btn');
  const body = document.createElement('div');
  body.className = 'artifact-preview-body';
  controls.append(versionSelect.el, openAppBtn, finderBtn, resizeBtn);
  header.append(title, controls);
  pane.append(header, body);

  const { restore, isExpanded } = createExpandablePane(pane, resizeBtn, expanded => {
    const label = expanded ? 'Kembali ke panel' : 'Perbesar pratinjau';
    resizeBtn.title = label;
    resizeBtn.setAttribute('aria-label', label);
    resizeBtn.replaceChildren(createIcon(expanded ? 'minimize' : 'maximize', { size: 16 }));
  });

  return {
    pane, title, versionSelect, openAppBtn, finderBtn, body, restore,
    show() {
      pane.hidden = false;
      if (!isExpanded()) pane.open = true;
    },
    hide() {
      restore();
      pane.hidden = true;
      pane.open = false;
    },
  };
}
