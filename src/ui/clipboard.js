/**
 * Copy text from a user-activated button and report the actual result.
 * @param {HTMLButtonElement} button
 * @param {() => string} getText
 * @param {(result: 'success' | 'error' | null) => void} [showResult]
 */
export function enableCopy(button, getText, showResult) {
  let timer;
  let busy = false;
  const label = button.textContent;
  const show = showResult ?? (result => {
    button.textContent = result === null ? label : result === 'success' ? 'Tersalin' : 'Gagal menyalin';
  });
  button.addEventListener('click', async () => {
    const text = getText();
    if (busy || !text) return;
    busy = true;
    clearTimeout(timer);
    try {
      await navigator.clipboard.writeText(text);
      show('success');
    } catch {
      show('error');
    } finally {
      busy = false;
      timer = setTimeout(() => show(null), 1500);
    }
  });
}
