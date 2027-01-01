// Permission choices of a chat, shared by the desktop composer and the phone client.
import { t } from '../core/i18n/index.js';
import { PERMISSIONS } from './agents.js';
import type { createPopover, PopoverMenuItem } from './popover.js';
import type { Conversation, PermissionPreset } from './state.js';

const PERMISSION_META = {
  'read-only': {
    icon: 'lock',
    descriptionKey: 'composer.permissions.plan_desc',
  },
  ask: {
    icon: 'shield',
    descriptionKey: 'composer.permissions.ask_claude',
  },
  edit: {
    icon: 'lock-open',
    descriptionKey: 'composer.permissions.auto_desc',
  },
} as const;

const ASK_PLATFORMS = ['desktop', 'tauri', 'bridge'];

/** `platformMode` is the platform that runs the agent, which for the phone is the Mac. */
export function supportsAsk(conv: Pick<Conversation, 'activeAgent' | 'remote'>, platformMode: string | undefined): boolean {
  return conv.activeAgent === 'claude' ||
    (!(conv.activeAgent === 'agy' && conv.remote) && ASK_PLATFORMS.includes(platformMode ?? ''));
}

function askDescription(agent: string): string {
  if (agent === 'codex') return t('composer.permissions.ask_codex');
  if (agent === 'agy') return t('composer.permissions.ask_agy');
  return t('composer.permissions.ask_claude');
}

/** Icon and texts of the pill for the chat's current permission. */
export function describePermission(conv: Conversation, platformMode: string | undefined) {
  const { icon } = PERMISSION_META[conv.activePermission] || PERMISSION_META.edit;
  const info = PERMISSIONS.find(item => item.id === conv.activePermission) || PERMISSIONS[1];
  const isAsk = conv.activePermission === 'ask';
  const limited = isAsk && !supportsAsk(conv, platformMode);
  const label = limited ? t('composer.permissions.limited') : info.label;
  return {
    icon,
    label,
    title: isAsk && !limited ? askDescription(conv.activeAgent) : label,
    ariaLabel: t('composer.permission.aria_named', { permission: label }),
  };
}

export function openPermissionMenu(popover: ReturnType<typeof createPopover>, options: {
  anchor: HTMLElement;
  conv: Conversation;
  platformMode: string | undefined;
  align?: 'left' | 'right';
  /** `null` hands the chat back to the project or global default. */
  onSelect: (permission: PermissionPreset | null) => void;
}): void {
  const { anchor, conv, platformMode, align = 'right', onSelect } = options;
  popover.openMenu({
    anchor,
    title: t('composer.permissions.title'),
    align,
    preferAbove: true,
    className: 'popover-permission',
    items: [
      ...PERMISSIONS.filter(perm => perm.id !== 'ask' || supportsAsk(conv, platformMode)).map((perm): PopoverMenuItem => ({
        label: perm.label,
        description: perm.id === 'ask' ? askDescription(conv.activeAgent) : t(PERMISSION_META[perm.id].descriptionKey),
        icon: PERMISSION_META[perm.id].icon,
        role: 'menuitemradio',
        checked: conv.activePermission === perm.id && Boolean(conv.permissionOverride),
        onSelect: () => onSelect(perm.id),
      })),
      {
        label: t('composer.permissions.from_settings'),
        description: t('composer.permissions.from_settings_desc'),
        icon: 'settings',
        role: 'menuitemradio',
        checked: !conv.permissionOverride,
        onSelect: () => onSelect(null),
      },
    ],
  });
}
