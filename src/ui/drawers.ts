// Narrow-screen (≤ 760px) drawer behaviour for the left sidebar and the right panel.

import { isInModalDialog } from './right-panel.js';

const NARROW_QUERY = '(max-width: 760px)';

export interface NarrowDrawerOptions {
  shell: HTMLElement;
  sidebar: { isCollapsed: () => boolean; toggleCollapsed: (next?: boolean) => void };
  panel: { isOpen: () => boolean; setOpen: (next: boolean, persist?: boolean) => void };
}

/**
 * On narrow screens both sidebars are drawers over a backdrop (shell ::before, see
 * responsive.css). Only one drawer may be open at a time, tapping the backdrop or
 * pressing Escape closes them, and entering the narrow layout starts with both closed.
 */
export function wireNarrowDrawers({ shell, sidebar, panel }: NarrowDrawerOptions): void {
  const mq = typeof window.matchMedia === 'function' ? window.matchMedia(NARROW_QUERY) : null;
  const isNarrow = () => (mq ? mq.matches : window.innerWidth <= 760);

  function closeAll() {
    if (!sidebar.isCollapsed()) sidebar.toggleCollapsed(true);
    if (panel.isOpen()) panel.setOpen(false);
  }

  // Keep the drawers mutually exclusive: whichever opened last stays open.
  let sideOpen = !sidebar.isCollapsed();
  let panelOpen = panel.isOpen();
  function syncExclusive() {
    const nextSide = !sidebar.isCollapsed();
    const nextPanel = panel.isOpen();
    const sideJustOpened = nextSide && !sideOpen;
    const panelJustOpened = nextPanel && !panelOpen;
    sideOpen = nextSide;
    panelOpen = nextPanel;
    if (!isNarrow() || !(nextSide && nextPanel)) return;
    if (panelJustOpened && !sideJustOpened) sidebar.toggleCollapsed(true);
    else panel.setOpen(false, false);
  }
  if (typeof MutationObserver === 'function') {
    new MutationObserver(syncExclusive).observe(shell, { attributes: true, attributeFilter: ['class'] });
  }

  // Tapping the backdrop (the shell's own ::before) closes the open drawer.
  shell.addEventListener('click', (event) => {
    if (event.target === shell && isNarrow()) closeAll();
  });

  window.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || event.defaultPrevented || !isNarrow()) return;
    const target = event.target && typeof (event.target as Element).closest === 'function' ? (event.target as Element) : null;
    if (isInModalDialog(event.target) || target?.closest?.('.popover-menu:not([hidden])')) return;
    if (sidebar.isCollapsed() && !panel.isOpen()) return;
    closeAll();
  });

  // Shrinking a wide window into the narrow layout must not leave drawers covering the chat.
  const onChange = () => {
    if (isNarrow()) closeAll();
  };
  if (mq && typeof mq.addEventListener === 'function') mq.addEventListener('change', onChange);
  else if (mq && typeof mq.addListener === 'function') mq.addListener(onChange);

  if (isNarrow() && !sidebar.isCollapsed() && panel.isOpen()) panel.setOpen(false, false);
}
