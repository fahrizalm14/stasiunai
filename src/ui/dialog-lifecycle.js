/** Give both settings forms the same dismissal and focus behavior. */
export function manageDialog(dialog, title, submit, titleId) {
  title.id = titleId;
  dialog.setAttribute('aria-labelledby', title.id);

  let trigger = null;
  dialog.addEventListener('close', () => {
    if (trigger?.isConnected) trigger.focus();
    trigger = null;
  });
  dialog.addEventListener('cancel', event => {
    if (submit.disabled) event.preventDefault();
  });

  function close() {
    if (dialog.open && !submit.disabled) dialog.close();
  }
  dialog.addEventListener('click', event => {
    if (event.target === dialog) close();
  });

  function open(focus) {
    if (dialog.open) return;
    trigger = document.activeElement;
    dialog.showModal();
    focus.focus();
  }

  return { close, open };
}
