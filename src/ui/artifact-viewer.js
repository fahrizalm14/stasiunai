import { createIcon } from './icons.js';

function viewerButton(icon, label, className = '') {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'panel-icon-btn ' + className;
  button.title = label;
  button.setAttribute('aria-label', label);
  button.appendChild(createIcon(icon, { size: 16 }));
  return button;
}

export function createArtifactViewer(reloadBtn) {
  const pane = document.createElement('dialog');
  pane.className = 'artifact-preview-pane';
  pane.setAttribute('aria-labelledby', 'artifact-preview-title');
  pane.setAttribute('role', 'region');
  pane.hidden = true;

  const header = document.createElement('div');
  header.className = 'artifact-preview-header';
  const title = document.createElement('span');
  title.id = 'artifact-preview-title';
  title.className = 'artifact-preview-title';
  const controls = document.createElement('div');
  controls.className = 'artifact-preview-controls';

  const versionSelect = document.createElement('select');
  versionSelect.className = 'artifact-version-select';
  versionSelect.setAttribute('aria-label', 'Pilih versi artefak');
  versionSelect.hidden = true;

  const openAppBtn = viewerButton('external-link', 'Buka di aplikasi bawaan');
  const finderBtn = viewerButton('folder-open', 'Tampilkan di Finder');
  const resizeBtn = viewerButton('maximize', 'Perbesar pratinjau', 'artifact-resize-btn');
  const body = document.createElement('div');
  body.className = 'artifact-preview-body';
  controls.append(versionSelect, reloadBtn, openAppBtn, finderBtn, resizeBtn);
  header.append(title, controls);
  pane.append(header, body);

  let expanded = false;

  function updateResizeButton() {
    const label = expanded ? 'Kembali ke panel' : 'Perbesar pratinjau';
    resizeBtn.title = label;
    resizeBtn.setAttribute('aria-label', label);
    resizeBtn.replaceChildren(createIcon(expanded ? 'minimize' : 'maximize', { size: 16 }));
  }

  function restore(focus = false) {
    if (!expanded) return;
    expanded = false;
    pane.close();
    pane.open = true;
    pane.setAttribute('role', 'region');
    updateResizeButton();
    if (focus) resizeBtn.focus();
  }

  function expand() {
    pane.open = false;
    pane.removeAttribute('role');
    pane.showModal();
    expanded = true;
    updateResizeButton();
    resizeBtn.focus();
  }

  resizeBtn.addEventListener('click', () => expanded ? restore(true) : expand());
  pane.addEventListener('cancel', event => {
    event.preventDefault();
    restore(true);
  });

  return {
    pane, title, versionSelect, openAppBtn, finderBtn, body, restore,
    show() {
      pane.hidden = false;
      if (!expanded) pane.open = true;
    },
    hide() {
      restore();
      pane.hidden = true;
      pane.open = false;
    },
  };
}
