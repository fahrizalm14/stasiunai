import { createIcon } from './icons.js';
import { createFileIcon } from './language-icons.js';
import { t } from '../core/i18n/index.js';

/**
 * @param {import('../platform/contract.js').DirEntry[]} entries
 * @param {boolean} showHidden
 * @param {string} order
 */
export function orderedPickerEntries(entries, showHidden, order) {
  const direction = order === 'desc' ? -1 : 1;
  return entries.filter(entry => showHidden || !entry.name.startsWith('.')).sort((a, b) =>
    Number(b.isDirectory) - Number(a.isDirectory) || direction * a.name.localeCompare(b.name, 'id'));
}

/** @param {import('../platform/contract.js').DirEntry} entry @param {boolean} thumbnail */
export function pickerEntryIcon(entry, thumbnail) {
  if (thumbnail && !entry.isDirectory) {
    const icon = createFileIcon(entry.name);
    icon.classList.add('folder-entry-icon');
    return icon;
  }
  return createIcon(entry.isDirectory ? 'folder' : 'file', {
    size: thumbnail ? 28 : 15, className: 'folder-entry-icon',
  });
}

export function buildFolderPicker(mountPoint) {
  const dialog = document.createElement('dialog');
  dialog.className = 'stasiun-dialog folder-picker-dialog';
  dialog.setAttribute('aria-label', 'Pilih folder kerja');

  const header = document.createElement('div');
  header.className = 'dialog-header';

  const titleEl = document.createElement('h2');
  titleEl.className = 'dialog-title';
  titleEl.id = 'stasiun-folder-picker-title';
  titleEl.textContent = 'Pilih folder kerja';
  dialog.setAttribute('aria-labelledby', titleEl.id);

  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'dialog-close';
  closeBtn.setAttribute('aria-label', 'Tutup');
  closeBtn.appendChild(createIcon('x', { size: 16 }));

  header.append(titleEl, closeBtn);

  // Toolbar: Home, Up, Breadcrumbs
  const toolbar = document.createElement('div');
  toolbar.className = 'folder-toolbar';

  const homeBtn = document.createElement('button');
  homeBtn.type = 'button';
  homeBtn.className = 'folder-tool-btn';
  homeBtn.append(createIcon('home', { size: 14 }), Object.assign(document.createElement('span'), { textContent: 'Folder rumah' }));

  const upBtn = document.createElement('button');
  upBtn.type = 'button';
  upBtn.className = 'folder-tool-btn';
  upBtn.append(createIcon('arrow-up', { size: 14 }), Object.assign(document.createElement('span'), { textContent: 'Ke atas' }));

  const hiddenLabel = document.createElement('label');
  hiddenLabel.className = 'folder-hidden-toggle';
  const hiddenCheck = document.createElement('input');
  hiddenCheck.type = 'checkbox';
  hiddenCheck.className = 'folder-hidden-check';
  const hiddenText = document.createElement('span');
  hiddenText.textContent = 'Tampilkan tersembunyi';
  hiddenLabel.append(hiddenCheck, hiddenText);

  toolbar.append(homeBtn, upBtn, hiddenLabel);

  const breadcrumbs = document.createElement('nav');
  breadcrumbs.className = 'folder-breadcrumbs';
  breadcrumbs.setAttribute('aria-label', 'Jalur folder');

  // Recent folders section
  const recentSection = document.createElement('div');
  recentSection.className = 'folder-recent-section';
  recentSection.hidden = true;
  const recentTitle = document.createElement('div');
  recentTitle.className = 'folder-section-label';
  recentTitle.textContent = 'Terakhir dipakai';
  const recentList = document.createElement('div');
  recentList.className = 'folder-recent-list';
  recentSection.append(recentTitle, recentList);

  // Main folder list
  const listWrap = document.createElement('div');
  listWrap.className = 'folder-list-wrap';

  const statusEl = document.createElement('div');
  statusEl.className = 'folder-list-status';
  statusEl.setAttribute('role', 'status');
  statusEl.hidden = true;

  const listEl = document.createElement('ul');
  listEl.className = 'folder-entry-list';
  listEl.setAttribute('role', 'listbox');

  listWrap.append(statusEl, listEl);

  const display = document.createElement('div');
  display.className = 'folder-display';
  const sortLabel = document.createElement('label');
  sortLabel.className = 'folder-sort-label';
  const sortText = document.createElement('span');
  const sort = document.createElement('select');
  sort.className = 'folder-sort';
  const orders = ['asc', 'desc'].map(value => {
    const option = document.createElement('option');
    option.value = value;
    sort.appendChild(option);
    return option;
  });
  sort.value = 'asc';
  sortLabel.append(sortText, sort);
  const modes = document.createElement('div');
  modes.className = 'folder-view-modes';
  modes.setAttribute('role', 'group');
  const listButton = document.createElement('button');
  const thumbnailButton = document.createElement('button');
  for (const button of [listButton, thumbnailButton]) {
    button.type = 'button';
    button.className = 'folder-tool-btn folder-view-btn';
    modes.appendChild(button);
  }
  display.append(sortLabel, modes);

  let thumbnail = false;
  function syncMode() {
    listEl.classList.toggle('is-thumbnail', thumbnail);
    listButton.setAttribute('aria-pressed', String(!thumbnail));
    thumbnailButton.setAttribute('aria-pressed', String(thumbnail));
  }
  syncMode();
  function translateDisplay() {
    sortText.textContent = t('picker.sort');
    orders[0].textContent = t('picker.name_asc');
    orders[1].textContent = t('picker.name_desc');
    modes.setAttribute('aria-label', t('picker.view'));
    listButton.textContent = t('picker.list');
    thumbnailButton.textContent = t('picker.thumbnails');
  }
  translateDisplay();

  // Secondary manual path input
  const manualForm = document.createElement('form');
  manualForm.className = 'folder-manual-form';
  const manualInput = document.createElement('input');
  manualInput.type = 'text';
  manualInput.className = 'folder-manual-input';
  manualInput.placeholder = 'Atau ketik path manual…';
  manualInput.spellcheck = false;
  manualInput.setAttribute('aria-label', 'Path folder manual');

  const manualGoBtn = document.createElement('button');
  manualGoBtn.type = 'submit';
  manualGoBtn.className = 'folder-tool-btn';
  manualGoBtn.textContent = 'Buka';
  manualForm.append(manualInput, manualGoBtn);

  // Footer
  const footer = document.createElement('div');
  footer.className = 'dialog-footer';

  const cancelBtn = document.createElement('button');
  cancelBtn.type = 'button';
  cancelBtn.className = 'btn-secondary';
  cancelBtn.textContent = 'Batal';

  const selectBtn = document.createElement('button');
  selectBtn.type = 'button';
  selectBtn.className = 'btn-primary';
  selectBtn.textContent = 'Pilih folder ini';

  footer.append(cancelBtn, selectBtn);

  dialog.append(header, toolbar, breadcrumbs, recentSection, display, listWrap, manualForm, footer);
  mountPoint.appendChild(dialog);
  return { dialog, closeBtn, toolbar, homeBtn, upBtn, hiddenLabel, hiddenCheck, breadcrumbs, recentSection, recentList,
    statusEl, listEl, listWrap, manualForm, manualInput, cancelBtn, selectBtn,
    sort, isThumbnail: () => thumbnail, translateDisplay,
    onDisplayChange(render) {
      sort.addEventListener('change', render);
      for (const [button, next] of /** @type {[HTMLButtonElement, boolean][]} */ ([[listButton, false], [thumbnailButton, true]])) {
        button.addEventListener('click', () => {
          if (thumbnail === next) return;
          thumbnail = next;
          syncMode();
          render();
        });
      }
    },
  };
}
