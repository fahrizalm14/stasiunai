// Small transient notification with an optional action (e.g. "Urungkan"). Text only, never markup.

/** @param {HTMLElement} mountPoint */
export function createToaster(mountPoint) {
  const el = document.createElement('div');
  el.className = 'toast';
  el.setAttribute('role', 'status');
  el.hidden = true;
  const text = document.createElement('span');
  const action = document.createElement('button');
  action.type = 'button';
  action.className = 'toast-action';
  action.hidden = true;
  el.append(text, action);
  mountPoint.appendChild(el);

  let timer = null;
  let handler = null;
  function hide() {
    clearTimeout(timer);
    el.hidden = true;
    handler = null;
  }
  action.addEventListener('click', () => {
    const run = handler;
    hide();
    run?.();
  });

  return {
    /** @param {string} message @param {{ actionLabel?: string, onAction?: () => void, ms?: number }} [options] */
    show(message, { actionLabel = '', onAction = null, ms = 8000 } = {}) {
      clearTimeout(timer);
      text.textContent = message;
      handler = onAction;
      action.hidden = !(actionLabel && onAction);
      action.textContent = actionLabel;
      el.hidden = false;
      timer = setTimeout(hide, ms);
    },
    hide,
  };
}
