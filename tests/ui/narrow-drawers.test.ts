import { describe, expect, test } from 'bun:test';
import { wireNarrowDrawers } from '../../src/ui/drawers.js';
import { withDOM } from './dom-fixture.js';

function createNarrowEnv(initialNarrow = true) {
  let narrow = initialNarrow;
  const listeners = new Set<() => void>();
  const mq = {
    get matches() { return narrow; },
    addEventListener: (_type: string, fn: () => void) => { listeners.add(fn); },
    removeEventListener: (_type: string, fn: () => void) => { listeners.delete(fn); },
  };
  const fakeWindow = Object.assign(new EventTarget(), {
    innerWidth: narrow ? 400 : 1200,
    matchMedia: () => mq,
  });

  const observers: Array<() => void> = [];
  class FakeMutationObserver {
    private cb: () => void;
    constructor(cb: () => void) {
      this.cb = cb;
      observers.push(cb);
    }
    observe(): void {}
    disconnect(): void {}
    trigger(): void { this.cb(); }
  }

  return {
    fakeWindow,
    FakeMutationObserver,
    setNarrow: (next: boolean) => {
      narrow = next;
      fakeWindow.innerWidth = next ? 400 : 1200;
      for (const fn of listeners) fn();
    },
    flushMutations: () => {
      for (const cb of observers) cb();
    },
  };
}

describe('Narrow-screen drawer behavior', () => {
  test('keeps left sidebar and right panel mutually exclusive on narrow screens', async () => {
    const env = createNarrowEnv(true);
    await withDOM(async () => {
      const shell = document.createElement('div');
      let collapsed = true;
      let panelOpen = false;
      const sidebar = {
        isCollapsed: () => collapsed,
        toggleCollapsed: (next?: boolean) => { collapsed = next ?? !collapsed; },
      };
      const panel = {
        isOpen: () => panelOpen,
        setOpen: (next: boolean) => { panelOpen = next; },
      };

      wireNarrowDrawers({ shell, sidebar, panel });

      // Opening sidebar stays open.
      collapsed = false;
      env.flushMutations();
      expect(collapsed).toBe(false);
      expect(panelOpen).toBe(false);

      // Opening right panel closes left sidebar.
      panelOpen = true;
      env.flushMutations();
      expect(panelOpen).toBe(true);
      expect(collapsed).toBe(true);

      // Re-opening left sidebar closes right panel.
      collapsed = false;
      env.flushMutations();
      expect(collapsed).toBe(false);
      expect(panelOpen).toBe(false);
    }, { window: env.fakeWindow, MutationObserver: env.FakeMutationObserver });
  });

  test('closes open drawers on backdrop click, Escape outside dialogs/popovers, and resize into narrow mode', async () => {
    const env = createNarrowEnv(true);
    await withDOM(async () => {
      const shell = document.createElement('div');
      const child = document.createElement('div');
      shell.append(child);

      let collapsed = false;
      let panelOpen = false;
      const sidebar = {
        isCollapsed: () => collapsed,
        toggleCollapsed: (next?: boolean) => { collapsed = next ?? !collapsed; },
      };
      const panel = {
        isOpen: () => panelOpen,
        setOpen: (next: boolean) => { panelOpen = next; },
      };

      wireNarrowDrawers({ shell, sidebar, panel });

      // Clicking inside a child does not close the drawer.
      child.dispatchEvent(new Event('click', { bubbles: true }));
      expect(collapsed).toBe(false);

      // Clicking the shell backdrop itself closes all open drawers.
      shell.dispatchEvent(new Event('click', { bubbles: false }));
      expect(collapsed).toBe(true);
      expect(panelOpen).toBe(false);

      // Escape inside a modal dialog or popover must NOT close the drawer.
      panelOpen = true;
      const modalTarget = Object.assign(document.createElement('button'), {
        closest: (selector: string) => selector.includes('dialog')
          ? { matches: () => true, getAttribute: () => null }
          : null,
      });
      const escInModal = Object.assign(new Event('keydown', { cancelable: true }), { key: 'Escape' });
      Object.defineProperty(escInModal, 'target', { value: modalTarget });
      window.dispatchEvent(escInModal);
      expect(panelOpen).toBe(true);

      const popoverTarget = Object.assign(document.createElement('button'), {
        closest: (selector: string) => selector.includes('popover-menu') ? {} : null,
      });
      const escInPopover = Object.assign(new Event('keydown', { cancelable: true }), { key: 'Escape' });
      Object.defineProperty(escInPopover, 'target', { value: popoverTarget });
      window.dispatchEvent(escInPopover);
      expect(panelOpen).toBe(true);

      // Normal Escape closes the drawer.
      const escNormal = Object.assign(new Event('keydown', { cancelable: true }), { key: 'Escape' });
      window.dispatchEvent(escNormal);
      expect(panelOpen).toBe(false);

      // Resizing from wide into narrow closes both drawers.
      env.setNarrow(false);
      collapsed = false;
      panelOpen = true;
      env.setNarrow(true);
      expect(collapsed).toBe(true);
      expect(panelOpen).toBe(false);
    }, { window: env.fakeWindow, MutationObserver: env.FakeMutationObserver });
  });
});
