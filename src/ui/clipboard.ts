/** Copy text from a user-activated button and report the actual result. */
export function enableCopy(button: HTMLButtonElement, getText: () => string, showResult?: (result: 'success' | 'error' | null) => void) {
  let timer: ReturnType<typeof setTimeout> | undefined;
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
