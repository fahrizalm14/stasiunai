// Permission of a chat on the phone. The Mac runs the agent, so it also decides which presets exist.
import { createIcon } from './icons.js';
import { describePermission, openPermissionMenu } from './permission-menu.js';
import type { createPopover } from './popover.js';
import { createUiButton, createUiElement } from './primitives.js';
import type { Conversation, PermissionPreset } from './state.js';

// Only the Mac app serves phones.
const HOST_PLATFORM = 'tauri';

export interface RemotePermissionPillView {
  conv: Conversation;
  /** False for a Mac with an older app, which does not know the command. */
  supported: boolean;
  disabled: boolean;
}

export function createRemotePermissionPill(
  popover: ReturnType<typeof createPopover>,
  onSelect: (conversationId: string, permission: PermissionPreset | null) => void,
) {
  let conv: Conversation | null = null;
  let shownIcon = '';
  const el = createUiButton({ variant: 'custom', className: 'composer-pill pill-permission', onClick: () => open() });
  el.setAttribute('aria-haspopup', 'menu');
  el.hidden = true;
  const icon = createUiElement('span', 'pill-icon-slot');
  const label = createUiElement('span', 'pill-label');
  el.append(icon, label, createIcon('chevron-down', { size: 13, className: 'pill-chevron' }));

  function open(): void {
    const target = conv;
    if (!target) return;
    openPermissionMenu(popover, {
      anchor: el, conv: target, platformMode: HOST_PLATFORM, align: 'left',
      onSelect: permission => onSelect(target.id, permission),
    });
  }

  return {
    el,
    render(view: RemotePermissionPillView): void {
      conv = view.conv;
      el.hidden = !view.supported;
      el.disabled = view.disabled;
      const shown = describePermission(view.conv, HOST_PLATFORM);
      if (shownIcon !== shown.icon) {
        shownIcon = shown.icon;
        icon.replaceChildren(createIcon(shown.icon, { size: 14, className: 'pill-icon' }));
      }
      label.textContent = shown.label;
      el.title = shown.title;
      el.setAttribute('aria-label', shown.ariaLabel);
    },
  };
}
