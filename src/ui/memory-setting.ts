// Settings control for memory extraction mode (off by default). Applies immediately.

import { createUiSelect } from './primitives.js';

const MODES = [
  { id: 'off', label: 'Mati', description: 'Hanya dari isian manual', hint: 'Memori hanya bertambah dari isian di tab Memori.' },
  { id: 'suggest', label: 'Saran', description: 'Tunggu persetujuan', hint: 'Saat kamu meninggalkan percakapan, AI menyarankan memori. Model internal membaca cuplikan chat setelah penyaringan. Saran menunggu persetujuan di tab Memori.' },
  { id: 'auto', label: 'Otomatis', description: 'Sesi langsung aktif', hint: 'Model internal membaca cuplikan chat setelah penyaringan. Memori sesi dapat langsung aktif. Saran untuk proyek atau global perlu disetujui dan dipindahkan lewat tab Memori.' },
];

export interface ExtractModeHandlers {
  getExtractMode?: () => Promise<string>;
  onSetExtractMode?: (mode: string) => Promise<void>;
}

export function createExtractModeField(handlers: ExtractModeHandlers) {
  const field = document.createElement('div');
  field.className = 'form-field memory-setting-field';
  const label = document.createElement('label');
  label.className = 'form-label';
  label.htmlFor = 'set-memory-mode';
  label.textContent = 'Penyimpanan memori';

  const hint = document.createElement('p');
  hint.className = 'form-hint';
  hint.id = 'set-memory-mode-hint';

  let current = 'off';
  const showHint = () => { hint.textContent = MODES.find(m => m.id === select.value)?.hint ?? ''; };

  const select = createUiSelect({
    id: 'set-memory-mode',
    describedBy: hint.id,
    value: current,
    options: MODES.map(m => ({ value: m.id, label: m.label, description: m.description })),
    onChange(nextValue) {
      const previous = current;
      current = nextValue;
      showHint();
      handlers.onSetExtractMode?.(current)?.catch?.(() => {
        current = previous;
        select.value = previous;
        showHint();
      });
    },
  });

  field.append(label, select.el, hint);
  showHint();

  return {
    el: field,
    async sync(available: boolean): Promise<void> {
      const getter = handlers.getExtractMode;
      field.hidden = !available || !getter;
      if (field.hidden || !getter) return;
      try { current = await getter(); } catch { current = 'off'; }
      select.value = MODES.some(m => m.id === current) ? current : 'off';
      showHint();
    },
  };
}
