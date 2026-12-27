// Shows one view in the chat, over the panel slot, or full screen. The element never moves in the DOM, because
// moving an iframe reloads it: panel and fullscreen lift the same element to the top layer instead.

export type Placement = 'home' | 'panel' | 'full';

/** Slot changes that no observer reports, such as a panel sliding in, are followed for this long. */
const FOLLOW_MS = 600;

export interface PlacementControl {
  current: () => Placement;
  /** `slot` is needed the first time a view goes to the panel. */
  move: (next: Placement, slot?: HTMLElement) => void;
  /** Where leaving fullscreen returns to. */
  back: () => Placement;
  release: () => void;
}

export function createPlacement(stage: HTMLElement, onMove: (placement: Placement) => void): PlacementControl {
  let placement: Placement = 'home';
  let before: Placement = 'home';
  let slot: HTMLElement | null = null;
  let followUntil = 0;
  let frame = 0;
  const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(follow) : null;

  function place() {
    if (placement !== 'panel' || !slot) return;
    const { left, top, right, bottom } = slot.getBoundingClientRect();
    const visible = right > left && bottom > top;
    // `visibility` keeps the frame's state; the view returns when its tab is shown again.
    stage.style.visibility = visible ? '' : 'hidden';
    if (!visible) return;
    Object.assign(stage.style, { left: `${left}px`, top: `${top}px`, width: `${right - left}px`, height: `${bottom - top}px` });
  }
  function step() {
    frame = 0;
    place();
    if (placement === 'panel' && performance.now() < followUntil) frame = requestAnimationFrame(step);
  }
  function follow() {
    followUntil = performance.now() + FOLLOW_MS;
    if (!frame) frame = requestAnimationFrame(step);
  }
  function lift() {
    if (stage.getAttribute('popover')) return;
    stage.setAttribute('popover', 'manual');
    stage.showPopover?.();
  }

  return {
    current: () => placement,
    back: () => (before === 'panel' && slot ? 'panel' : 'home'),
    move(next, nextSlot) {
      if (nextSlot) slot = nextSlot;
      if (next === 'panel' && !slot) return;
      if (next === placement && !nextSlot) return;
      if (next === 'full') before = placement;
      placement = next;
      stage.dataset.placement = next;
      observer?.disconnect();
      window.removeEventListener('resize', follow);
      Object.assign(stage.style, { left: '', top: '', width: '', height: '', visibility: '' });
      if (next === 'home') {
        stage.hidePopover?.();
        stage.removeAttribute('popover');
      } else lift();
      if (next === 'panel' && slot) {
        observer?.observe(slot);
        observer?.observe(document.documentElement);
        window.addEventListener('resize', follow);
        place();
        follow();
      }
      onMove(next);
    },
    release() {
      placement = 'home';
      observer?.disconnect();
      window.removeEventListener('resize', follow);
      slot = null;
    },
  };
}
