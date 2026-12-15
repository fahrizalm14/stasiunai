// Settings switch for automatic memory extraction (off by default). Applies immediately.

/**
 * @param {{ getAutoExtract?: () => Promise<boolean>, onSetAutoExtract?: (on: boolean) => Promise<void> }} handlers
 */
export function createAutoExtractField(handlers) {
  const field = document.createElement('div');
  field.className = 'form-field memory-setting-field';
  const label = document.createElement('label');
  label.className = 'folder-hidden-toggle';
  const input = document.createElement('input');
  input.type = 'checkbox';
  input.id = 'set-memory-auto';
  const text = document.createElement('span');
  text.textContent = 'Ekstraksi memori otomatis';
  label.append(input, text);
  const hint = document.createElement('p');
  hint.className = 'form-hint';
  hint.id = 'set-memory-auto-hint';
  hint.textContent = 'Saat kamu meninggalkan percakapan, model murah menyarankan memori. Hasilnya menunggu persetujuanmu di tab Memori dan tidak dikirim ke agen sebelum disetujui.';
  input.setAttribute('aria-describedby', hint.id);
  field.append(label, hint);

  input.addEventListener('change', () => {
    const on = input.checked;
    handlers.onSetAutoExtract?.(on)?.catch?.(() => { input.checked = !on; });
  });

  return {
    el: field,
    /** @param {boolean} available */
    async sync(available) {
      field.hidden = !available || !handlers.getAutoExtract;
      if (field.hidden) return;
      try { input.checked = await handlers.getAutoExtract(); } catch { input.checked = false; }
    },
  };
}
