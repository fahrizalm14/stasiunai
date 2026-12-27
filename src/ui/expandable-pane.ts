// A panel <dialog> that toggles between its docked place and a modal covering the whole window.
// The element never moves in the DOM, so an iframe inside it keeps its page.

/**
 * @param button focused after each toggle
 * @param onChange updates the button label and icon
 */
export function createExpandablePane(pane: HTMLDialogElement, button: HTMLElement, onChange: (expanded: boolean) => void) {
  let expanded = false;
  pane.setAttribute('role', 'region');

  function restore(focus = false) {
    if (!expanded) return;
    expanded = false;
    pane.close();
    pane.open = true;
    pane.setAttribute('role', 'region');
    onChange(false);
    if (focus) button.focus();
  }

  function expand() {
    pane.open = false;
    pane.removeAttribute('role');
    pane.showModal();
    // WKWebView keeps the docked size in the top layer until the pane is laid out from scratch.
    pane.style.display = 'none';
    void pane.offsetWidth;
    pane.style.display = '';
    expanded = true;
    onChange(true);
    button.focus();
  }

  button.addEventListener('click', () => expanded ? restore(true) : expand());
  pane.addEventListener('cancel', event => {
    event.preventDefault();
    restore(true);
  });

  return { restore, isExpanded: () => expanded };
}
