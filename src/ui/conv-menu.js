// Backwards-compatible wrapper around the shared accessible popover component.

import { createPopover } from './popover.js';

/**
 * @typedef {import('./popover.js').PopoverMenuItem} MenuItem
 */

/**
 * Create a single shared floating popover menu mounted in the app shell.
 * @param {HTMLElement} mountPoint
 */
export function createPopoverMenu(mountPoint) {
  return createPopover(mountPoint);
}
