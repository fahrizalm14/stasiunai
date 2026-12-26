/** Enable native `closedby="any"` light-dismiss with a bounding-rect fallback for browsers without it. */
export function bindLightDismiss(dialog: HTMLDialogElement, onDismiss: () => void) {
  dialog.setAttribute('closedby', 'any');
  const hasNativeClosedBy = typeof HTMLDialogElement !== 'undefined' && 'closedBy' in HTMLDialogElement.prototype;
  if (hasNativeClosedBy) return;

  const isOutside = (event: MouseEvent) => {
    if (typeof event.clientX !== 'number' || typeof event.clientY !== 'number') {
      return event.target === dialog;
    }
    const rect = dialog.getBoundingClientRect();
    return (
      event.clientX < rect.left ||
      event.clientX > rect.right ||
      event.clientY < rect.top ||
      event.clientY > rect.bottom
    );
  };

  let pressedOutside = false;
  dialog.addEventListener('pointerdown', event => {
    pressedOutside = isOutside(event);
  });
  dialog.addEventListener('pointerup', event => {
    if (pressedOutside && isOutside(event)) onDismiss();
    pressedOutside = false;
  });
  // Keep click fallback for synthetic test events or environments without pointer events.
  dialog.addEventListener('click', event => {
    if (event.target === dialog && typeof event.clientX !== 'number') onDismiss();
  });
}

/** Give both settings forms the same dismissal and focus behavior. */
export function manageDialog(dialog: HTMLDialogElement, title: HTMLElement, submit: HTMLButtonElement, titleId: string) {
  title.id = titleId;
  dialog.setAttribute('aria-labelledby', title.id);

  let trigger: Element | null = null;
  dialog.addEventListener('close', () => {
    if (trigger?.isConnected) (trigger as HTMLElement).focus();
    trigger = null;
  });
  dialog.addEventListener('cancel', event => {
    if (submit.disabled) event.preventDefault();
  });

  function close() {
    if (dialog.open && !submit.disabled) dialog.close();
  }
  bindLightDismiss(dialog, close);

  function open(focus: HTMLElement) {
    if (dialog.open) return;
    trigger = document.activeElement;
    dialog.showModal();
    focus.focus();
  }

  return { close, open };
}
