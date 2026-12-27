// Settings rows for code appearance: palette, font size, line height and ligatures.
// Rows follow the Tema control pattern in settings-dialog.ts. Storage and DOM updates happen in app.ts.

import { createUiSegmented, createUiSelect, createUiSwitch } from './primitives.js';
import {
  CODE_FONT_SIZES,
  CODE_LINE_HEIGHTS,
  CODE_THEME_CHOICES,
  DEFAULT_CODE_APPEARANCE,
  type CodeAppearance,
} from './code-appearance.js';

export interface CodeAppearanceSettingsHandlers {
  getCodeAppearance?: () => CodeAppearance;
  onSetCodeAppearance?: (patch: Partial<CodeAppearance>) => void;
}

export interface CodeAppearanceSettingsFields {
  rows: HTMLElement[];
  sync: () => void;
}

/** Build the four code appearance rows. Each change is sent to the handler, then the controls re-read state. */
export function createCodeAppearanceFields(handlers: CodeAppearanceSettingsHandlers): CodeAppearanceSettingsFields {
  const current = (): CodeAppearance => handlers.getCodeAppearance?.() ?? DEFAULT_CODE_APPEARANCE;
  const update = (patch: Partial<CodeAppearance>) => {
    handlers.onSetCodeAppearance?.(patch);
    sync();
  };

  const themeRow = createRow('stasiun-code-theme-label', 'Tema kode',
    'Warna sintaks untuk editor, kode chat, diff, dan pratinjau berkas.');
  const themeControl = createUiSegmented({
    labelledBy: themeRow.labelId,
    value: current().theme,
    itemClassName: 'theme-segment-btn',
    items: [
      { value: 'system', label: 'Ikuti aplikasi' },
      { value: 'one-dark', label: 'One Dark' },
      { value: 'one-light', label: 'One Light' },
    ],
    onChange(value) {
      const theme = CODE_THEME_CHOICES.find(choice => choice === value);
      if (theme) update({ theme });
    },
  });
  themeRow.field.append(themeRow.meta, themeControl.el);

  const sizeRow = createRow('stasiun-code-size-label', 'Ukuran font kode',
    'Berlaku untuk editor, kode chat, dan diff.');
  const sizeControl = createUiSelect({
    options: CODE_FONT_SIZES.map(size => ({ value: String(size), label: `${size} px` })),
    value: String(current().fontSize),
    ariaLabel: 'Ukuran font kode',
    className: 'code-appearance-select',
    onChange(value) { update({ fontSize: Number(value) }); },
  });
  sizeRow.field.append(sizeRow.meta, sizeControl.el);

  const heightRow = createRow('stasiun-code-height-label', 'Tinggi baris',
    'Jarak antarbaris pada kode.');
  const heightControl = createUiSelect({
    options: CODE_LINE_HEIGHTS.map(height => ({ value: String(height), label: String(height) })),
    value: String(current().lineHeight),
    ariaLabel: 'Tinggi baris kode',
    className: 'code-appearance-select',
    onChange(value) { update({ lineHeight: Number(value) }); },
  });
  heightRow.field.append(heightRow.meta, heightControl.el);

  const ligatureRow = createRow('stasiun-code-ligature-label', 'Ligatur',
    'Gabungkan simbol seperti => dan !=. Teks yang disalin tetap sama.');
  const ligatureControl = createUiSwitch({
    checked: current().ligatures,
    ariaLabel: 'Ligatur kode',
    onChange(checked) { update({ ligatures: checked }); },
  });
  ligatureRow.field.append(ligatureRow.meta, ligatureControl.el);

  function sync() {
    const prefs = current();
    themeControl.value = prefs.theme;
    sizeControl.value = String(prefs.fontSize);
    heightControl.value = String(prefs.lineHeight);
    ligatureControl.checked = prefs.ligatures;
  }

  return {
    rows: [themeRow.field, sizeRow.field, heightRow.field, ligatureRow.field],
    sync,
  };
}

/** Label and description pair for a horizontal row. The control is appended by the caller. */
function createRow(labelId: string, title: string, desc: string) {
  const field = document.createElement('div');
  field.className = 'form-field code-appearance-field settings-row';
  const meta = document.createElement('div');
  meta.className = 'settings-row-meta';
  const label = document.createElement('span');
  label.className = 'form-label';
  label.id = labelId;
  label.textContent = title;
  const descEl = document.createElement('span');
  descEl.className = 'settings-row-desc';
  descEl.textContent = desc;
  meta.append(label, descEl);
  return { field, meta, labelId };
}
