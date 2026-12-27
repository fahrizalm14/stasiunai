import { createUiButton } from './primitives.js';
// Reusable accessible floating popover for menus, radio pickers, and compact forms.

import { createIcon } from './icons.js';

export interface PopoverMenuItem {
  label?: string;
  description?: string;
  badge?: string;
  icon?: Parameters<typeof createIcon>[0];
  iconNode?: HTMLElement | SVGSVGElement;
  role?: 'menuitem' | 'menuitemradio';
  checked?: boolean;
  disabled?: boolean;
  danger?: boolean;
  separator?: boolean;
  sectionLabel?: string;
  onSelect?: () => void;
}

export interface FloatingPanelPosition {
  anchor?: HTMLElement;
  x?: number;
  y?: number;
  align?: 'left' | 'right';
  preferAbove?: boolean;
  minWidth?: number;
  estimatedHeight?: number;
}

/**
 * Compute viewport-clamped fixed coordinates for a floating panel.
 * Opens upward when space below is tight or preferAbove is set.
 */
export function positionFloatingPanel(panel: HTMLElement, opts: FloatingPanelPosition) {
  const vw = window.innerWidth || 1024;
  const vh = window.innerHeight || 768;
  const width = panel.offsetWidth || opts.minWidth || 200;
  const height = panel.offsetHeight || opts.estimatedHeight || 160;
  const gap = 6;

  let left = typeof opts.x === 'number' ? opts.x : 12;
  let top = typeof opts.y === 'number' ? opts.y : 12;

  let openAbove = false;
  if (opts.anchor && opts.x === undefined && opts.y === undefined) {
    const rect = opts.anchor.getBoundingClientRect();
    const rRight = rect.right ?? 190;
    const rBottom = rect.bottom ?? 50;
    const rLeft = rect.left ?? Math.max(8, rRight - 120);
    const rTop = rect.top ?? Math.max(8, rBottom - 32);

    left = opts.align === 'right' ? rRight - width : rLeft;

    const spaceBelow = vh - rBottom - 8;
    const spaceAbove = rTop - 8;
    openAbove = opts.preferAbove
      ? spaceAbove >= Math.min(height, 120) || spaceAbove > spaceBelow
      : spaceBelow < height && spaceAbove > spaceBelow;

    top = openAbove ? rTop - height - gap : rBottom + gap;
  }

  const maxLeft = Math.max(8, vw - width - 8);
  const maxTop = Math.max(8, vh - height - 8);
  panel.style.transformOrigin = `${opts.align === 'right' ? 'right' : 'left'} ${openAbove ? 'bottom' : 'top'}`;
  panel.style.left = `${Math.max(8, Math.min(left, maxLeft))}px`;
  panel.style.top = `${Math.max(8, Math.min(top, maxTop))}px`;
}

/** Return enabled focusable menu buttons within a container. */
export function getFocusableMenuButtons(root: HTMLElement): HTMLButtonElement[] {
  return Array.from(root.querySelectorAll('button')).filter(
    (btn) => !btn.disabled && btn.dataset?.disabled !== 'true',
  );
}

/** Create a single shared floating popover mounted in the app shell. */
export function createPopover(mountPoint: HTMLElement, { restoreFocusOnDismiss = false }: { restoreFocusOnDismiss?: boolean } = {}) {
  const panel = document.createElement('div');
  panel.className = 'popover-menu';
  panel.setAttribute('role', 'menu');
  panel.hidden = true;
  mountPoint.appendChild(panel);

  let activeAnchor: HTMLElement | null = null;
  let returnFocusEl: HTMLElement | null = null;
  let onCloseHandler: (() => void) | null = null;
  let customKeyDown: ((event: KeyboardEvent) => boolean) | null = null;
  const extraPanels: Set<HTMLElement> = new Set();

  function registerExtraPanel(el: HTMLElement) {
    extraPanels.add(el);
  }

  function unregisterExtraPanel(el: HTMLElement) {
    extraPanels.delete(el);
  }

  function isInsideAnyPanel(target: EventTarget | null) {
    if (!(target instanceof Node)) return false;
    if (panel.contains(target)) return true;
    for (const extra of extraPanels) {
      if (extra.contains(target)) return true;
    }
    return false;
  }

  function close(restoreFocus = false) {
    if (panel.hidden) return;
    panel.hidden = true;
    panel.className = 'popover-menu';
    panel.replaceChildren();
    document.removeEventListener('pointerdown', onOutsidePointer, true);
    document.removeEventListener('keydown', onKeyDown, true);
    window.removeEventListener('resize', onWindowChange);
    window.removeEventListener('blur', onWindowChange);

    const cb = onCloseHandler;
    onCloseHandler = null;
    customKeyDown = null;
    extraPanels.clear();
    if (cb) cb();

    const target = returnFocusEl;
    activeAnchor = null;
    returnFocusEl = null;
    target?.setAttribute('aria-expanded', 'false');
    if (restoreFocus && target?.isConnected) {
      target.focus();
    }
  }

  function onOutsidePointer(event: Event) {
    if (isInsideAnyPanel(event.target)) return;
    if (restoreFocusOnDismiss && activeAnchor?.contains(event.target as Node)) return;
    close(restoreFocusOnDismiss);
  }

  function onWindowChange() {
    close(restoreFocusOnDismiss);
  }

  function onKeyDown(event: KeyboardEvent) {
    if (customKeyDown && customKeyDown(event) === true) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      close(true);
      return;
    }
    if (event.key === 'Tab') {
      close(true);
      return;
    }
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    const buttons = getFocusableMenuButtons(panel);
    if (!buttons.length) return;
    event.preventDefault();
    const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
    const delta = event.key === 'ArrowDown' ? 1 : -1;
    const next = index === -1 ? (delta > 0 ? 0 : buttons.length - 1) : (index + delta + buttons.length) % buttons.length;
    const button = buttons[next];
    button.focus();
    if (panel.scrollHeight > panel.clientHeight) button.scrollIntoView({ block: 'nearest' });
  }

  /** Open a custom popover panel (e.g. folder path input or grouped model menu). */
  function openCustom(
    opts: { anchor?: HTMLElement, x?: number, y?: number, content: HTMLElement | DocumentFragment, className?: string, role?: string, label?: string, align?: 'left' | 'right', preferAbove?: boolean, minWidth?: number, estimatedHeight?: number, focusSelector?: string, onClose?: () => void, onKeyDown?: (event: KeyboardEvent) => boolean },
  ) {
    if (opts.anchor && !panel.hidden && activeAnchor === opts.anchor && opts.x === undefined) {
      close(true);
      return false;
    }
    close(false);

    activeAnchor = opts.anchor || null;
    returnFocusEl = opts.anchor || (document.activeElement as HTMLElement | null);
    returnFocusEl?.setAttribute('aria-expanded', 'true');
    onCloseHandler = opts.onClose || null;
    customKeyDown = opts.onKeyDown || null;

    panel.className = opts.className ? `popover-menu ${opts.className}` : 'popover-menu';
    panel.setAttribute('role', opts.role || 'menu');
    if (opts.label) panel.setAttribute('aria-label', opts.label);
    else panel.removeAttribute('aria-label');

    panel.replaceChildren(opts.content);
    panel.hidden = false;

    positionFloatingPanel(panel, opts);

    document.addEventListener('pointerdown', onOutsidePointer, true);
    document.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('resize', onWindowChange);
    window.addEventListener('blur', onWindowChange);

    if (opts.focusSelector) {
      const target = panel.querySelector(opts.focusSelector);
      if (target && 'focus' in target && typeof target.focus === 'function') target.focus();
    } else {
      const first = getFocusableMenuButtons(panel)[0];
      if (first && typeof first.focus === 'function') first.focus();
    }
    return true;
  }

  /** Open a structured menu popover anchored to a trigger element or coordinates. */
  function openMenu(
    opts: { anchor?: HTMLElement, x?: number, y?: number, items: PopoverMenuItem[], title?: string, align?: 'left' | 'right', preferAbove?: boolean, className?: string },
  ) {
    const items = opts.items || [];
    if (!items.length) return false;

    const frag = document.createDocumentFragment();
    if (opts.title) {
      const titleEl = document.createElement('div');
      titleEl.className = 'popover-title';
      titleEl.textContent = opts.title;
      frag.appendChild(titleEl);
    }

    for (const item of items) {
      if (item.separator) {
        const sep = document.createElement('div');
        sep.className = 'popover-divider';
        sep.setAttribute('role', 'separator');
        frag.appendChild(sep);
        continue;
      }
      if (item.sectionLabel) {
        const sec = document.createElement('div');
        sec.className = 'popover-section-label';
        sec.textContent = item.sectionLabel;
        frag.appendChild(sec);
        continue;
      }

      const btn = createUiButton({ variant: 'custom' });
      const classes = ['popover-item'];
      if (item.danger) classes.push('is-danger');
      if (item.checked) classes.push('is-checked');
      if (item.disabled) classes.push('is-disabled');
      if (item.description) classes.push('has-desc');
      btn.className = classes.join(' ');
      btn.setAttribute('role', item.role || 'menuitem');
      if (item.role === 'menuitemradio') {
        btn.setAttribute('aria-checked', String(Boolean(item.checked)));
      }
      if (item.disabled) {
        btn.disabled = true;
        btn.setAttribute('aria-disabled', 'true');
        btn.dataset.disabled = 'true';
      }

      if (item.iconNode) {
        btn.appendChild(item.iconNode);
      } else if (item.icon) {
        btn.appendChild(createIcon(item.icon, { size: 15, className: 'popover-item-icon' }));
      }

      if (item.description) {
        const textWrap = document.createElement('span');
        textWrap.className = 'popover-item-text';
        const labelEl = document.createElement('span');
        labelEl.className = 'popover-item-label';
        labelEl.textContent = item.label || '';
        const descEl = document.createElement('span');
        descEl.className = 'popover-item-desc';
        descEl.textContent = item.description;
        textWrap.append(labelEl, descEl);
        btn.appendChild(textWrap);
      } else {
        const labelEl = document.createElement('span');
        labelEl.className = 'popover-item-label';
        labelEl.textContent = item.label || '';
        btn.appendChild(labelEl);
      }

      if (item.badge) {
        const badgeEl = document.createElement('span');
        badgeEl.className = 'popover-item-badge';
        badgeEl.textContent = item.badge;
        btn.appendChild(badgeEl);
      }

      if (item.checked) {
        btn.appendChild(createIcon('check', { size: 14, className: 'popover-check' }));
      }

      btn.addEventListener('click', (event) => {
        event.stopPropagation();
        if (item.disabled) return;
        close(true);
        item.onSelect?.();
      });
      frag.appendChild(btn);
    }

    return openCustom({
      anchor: opts.anchor,
      x: opts.x,
      y: opts.y,
      align: opts.align ?? (opts.anchor ? 'right' : 'left'),
      preferAbove: opts.preferAbove,
      className: opts.className,
      content: frag,
      estimatedHeight: items.length * 38 + (opts.title ? 32 : 12),
    });
  }

  function isOpen(anchor?: HTMLElement) {
    if (panel.hidden) return false;
    return anchor ? activeAnchor === anchor : true;
  }

  function reposition(opts: FloatingPanelPosition) {
    if (!panel.hidden) positionFloatingPanel(panel, opts);
  }

  return {
    mountPoint,
    panel,
    open: openMenu,
    openMenu,
    openCustom,
    close,
    isOpen,
    reposition,
    registerExtraPanel,
    unregisterExtraPanel,
  };
}
