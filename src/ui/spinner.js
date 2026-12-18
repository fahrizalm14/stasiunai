// Small accessible CSS spinner and async button busy-state helper.

/**
 * Create an inline spinner element. Respects prefers-reduced-motion via CSS.
 * @param {{ size?: number, className?: string }} [opts]
 * @returns {HTMLSpanElement}
 */
export function createSpinner(opts = {}) {
  const size = opts.size ?? 14;
  const el = document.createElement('span');
  el.className = opts.className ? `ui-spinner ${opts.className}` : 'ui-spinner';
  el.style.width = `${size}px`;
  el.style.height = `${size}px`;
  el.setAttribute('aria-hidden', 'true');
  return el;
}

/** Create a decorative 12-square activity indicator. */
export function createDotMatrix(opts = {}) {
  const el = document.createElement('span');
  el.className = opts.className ? `ui-dot-matrix ${opts.className}` : 'ui-dot-matrix';
  el.setAttribute('aria-hidden', 'true');
  for (let index = 0; index < 12; index += 1) {
    const dot = document.createElement('span');
    dot.style.animationDelay = `${index * 70}ms`;
    el.append(dot);
  }
  return el;
}

/** @type {WeakMap<HTMLButtonElement, { nodes: Node[], text: string }>} */
const savedButtonState = new WeakMap();

/**
 * Toggle busy state on a button: disables it and shows a spinner + label while busy.
 * Restores original children when busy is false.
 * @param {HTMLButtonElement} button
 * @param {boolean} busy
 * @param {string} [busyLabel]
 */
export function setButtonBusy(button, busy, busyLabel) {
  if (busy) {
    if (!savedButtonState.has(button)) {
      savedButtonState.set(button, {
        nodes: [...button.children],
        text: button.textContent || '',
      });
    }
    button.disabled = true;
    button.classList.add('is-busy');
    button.setAttribute('aria-busy', 'true');
    const labelText = busyLabel || savedButtonState.get(button)?.text || '';
    const span = document.createElement('span');
    span.textContent = labelText;
    button.replaceChildren(createSpinner({ size: 13 }), span);
  } else {
    button.disabled = false;
    button.classList.remove('is-busy');
    button.removeAttribute('aria-busy');
    const saved = savedButtonState.get(button);
    if (saved) {
      savedButtonState.delete(button);
      if (saved.nodes.length) button.replaceChildren(...saved.nodes);
      else button.textContent = saved.text;
    }
  }
}
