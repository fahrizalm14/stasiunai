// Settings control for memory extraction mode (off by default). Applies immediately.

const MODES = [
  { id: 'off', label: 'Mati', hint: 'Memori hanya bertambah dari isian di tab Memori.' },
  { id: 'suggest', label: 'Saran', hint: 'Saat kamu meninggalkan percakapan, AI menyarankan memori. Model internal membaca cuplikan chat setelah penyaringan. Saran menunggu persetujuan di tab Memori.' },
  { id: 'auto', label: 'Otomatis', hint: 'Model internal membaca cuplikan chat setelah penyaringan. Memori sesi dapat langsung aktif. Saran untuk proyek atau global perlu disetujui dan dipindahkan lewat tab Memori.' },
];

/**
 * @param {{ getExtractMode?: () => Promise<string>, onSetExtractMode?: (mode: string) => Promise<void> }} handlers
 */
export function createExtractModeField(handlers) {
  const field = document.createElement('div');
  field.className = 'form-field memory-setting-field';
  const label = document.createElement('label');
  label.className = 'form-label';
  label.htmlFor = 'set-memory-mode';
  label.textContent = 'Penyimpanan memori';
  const select = document.createElement('select');
  select.className = 'form-select';
  select.id = 'set-memory-mode';
  for (const mode of MODES) {
    const option = document.createElement('option');
    option.value = mode.id;
    option.textContent = mode.label;
    select.appendChild(option);
  }
  const hint = document.createElement('p');
  hint.className = 'form-hint';
  hint.id = 'set-memory-mode-hint';
  select.setAttribute('aria-describedby', hint.id);
  field.append(label, select, hint);

  let current = 'off';
  const showHint = () => { hint.textContent = MODES.find(m => m.id === select.value)?.hint ?? ''; };
  select.addEventListener('change', () => {
    const previous = current;
    current = select.value;
    showHint();
    handlers.onSetExtractMode?.(current)?.catch?.(() => { current = previous; select.value = previous; showHint(); });
  });

  return {
    el: field,
    /** @param {boolean} available */
    async sync(available) {
      field.hidden = !available || !handlers.getExtractMode;
      if (field.hidden) return;
      try { current = await handlers.getExtractMode(); } catch { current = 'off'; }
      select.value = MODES.some(m => m.id === current) ? current : 'off';
      showHint();
    },
  };
}
