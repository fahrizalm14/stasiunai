// Backwards-compatible wrapper around the shared accessible popover component.

import { createPopover, type PopoverMenuItem } from './popover.js';

export type MenuItem = PopoverMenuItem;

/** Create a single shared floating popover menu mounted in the app shell. */
export function createPopoverMenu(mountPoint: HTMLElement) {
  return createPopover(mountPoint);
}
