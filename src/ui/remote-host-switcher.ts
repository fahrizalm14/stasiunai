// Stage 5: compact computer switcher + active device counter mounted near Settings in the sidebar.
import type { HostConnectionStatus, RemoteDeviceRecord, RemoteHostProfile } from '../core/remote/types.js';
import { createIcon } from './icons.js';
import { createPopover } from './popover.js';
import { createUiButton } from './primitives.js';

export interface RemoteHostSwitcherHandlers {
  isVisible: () => boolean;
  listHosts: () => RemoteHostProfile[];
  getActiveHostId: () => string;
  onSelectHost: (hostId: string) => void | Promise<void>;
  listDevices: () => RemoteDeviceRecord[];
  activeDeviceCount: () => number;
  onDisconnectDevice: (deviceId: string) => Promise<void> | void;
  onDisconnectAll: () => Promise<void> | void;
  onRevokeDevice: (deviceId: string) => Promise<void> | void;
  onUnlockDevice: (deviceId: string) => Promise<void> | void;
  onConnectPeer?: () => void;
  onOpenRemoteSettings?: () => void;
  onEditPeer?: (host: RemoteHostProfile) => void;
  onRemovePeer?: (host: RemoteHostProfile) => Promise<void> | void;
  onRefreshPeers?: () => Promise<void> | void;
}

const STATUS_LABELS: Record<HostConnectionStatus, string> = {
  local: 'Lokal',
  online: 'Online',
  offline: 'Offline',
};

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className = '', text = ''): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

function statusDot(status: HostConnectionStatus): HTMLElement {
  const dot = el('span', `remote-status-dot is-${status}`);
  dot.setAttribute('aria-hidden', 'true');
  return dot;
}

function deviceBadge(device: RemoteDeviceRecord): HTMLElement {
  if (device.revoked) return el('span', 'remote-status-chip is-muted', 'Dicabut');
  if (device.locked) return el('span', 'remote-status-chip is-danger', 'Terkunci');
  if (device.connected) return el('span', 'remote-status-chip is-ok', 'Aktif');
  return el('span', 'remote-status-chip is-warn', 'Terputus');
}

/**
 * Combined computer switcher and active device badge at the bottom of the sidebar near Settings.
 * Stays hidden before Remote is enabled or paired.
 */
export function createRemoteHostSwitcher(handlers: RemoteHostSwitcherHandlers, popoverMount?: HTMLElement) {
  const slot = el('div', 'sidebar-remote-slot');
  slot.hidden = true;

  const trigger = createUiButton({
    variant: 'custom',
    className: 'remote-host-switcher-btn',
    ariaLabel: 'Pilih komputer dan kelola perangkat Remote',
  });
  trigger.setAttribute('aria-haspopup', 'dialog');
  trigger.setAttribute('aria-expanded', 'false');

  const lead = el('span', 'remote-host-switcher-lead');
  const triggerDot = statusDot('local');
  const triggerName = el('span', 'remote-host-switcher-name', 'Komputer ini');
  lead.append(triggerDot, triggerName);

  const countBadge = el('span', 'remote-host-device-count', '0');
  countBadge.title = 'Jumlah perangkat remote aktif';
  const chevron = createIcon('chevron-down', { size: 13, className: 'remote-host-chevron' });
  trigger.append(lead, countBadge, chevron);

  slot.append(trigger);

  const popover = createPopover(popoverMount ?? slot.ownerDocument?.body ?? document.body ?? slot, { restoreFocusOnDismiss: true });
  let confirmRevokeId: string | null = null;
  let confirmRemoveHostId: string | null = null;
  let openState = false;
  let contentRoot: HTMLElement | null = null;

  function renderPopoverContent(container: HTMLElement): void {
    const activeId = handlers.getActiveHostId();
    const hosts = handlers.listHosts();
    const devices = handlers.listDevices();
    const activeCount = handlers.activeDeviceCount();

    const parts: HTMLElement[] = [el('div', 'popover-section-label', 'Komputer')];

    for (const host of hosts) {
      const isCurrent = host.id === activeId;
      const item = createUiButton({
        variant: 'custom',
        className: `popover-item remote-host-option${isCurrent ? ' is-checked' : ''}`,
        onClick: async () => {
          popover.close(true);
          if (!isCurrent) await handlers.onSelectHost(host.id);
          render();
        },
      });
      const main = el('span', 'remote-host-option-main');
      main.append(statusDot(host.status), el('span', 'remote-host-option-name', host.name));
      const meta = el('span', 'remote-host-option-meta', STATUS_LABELS[host.status]);
      item.append(main, meta);
      if (isCurrent) item.append(createIcon('check', { size: 14 }));

      if (!host.isLocal && (handlers.onEditPeer || handlers.onRemovePeer)) {
        const hostRow = el('div', 'remote-host-row');
        hostRow.append(item);
        const hostActions = el('div', 'remote-popover-device-actions');
        if (handlers.onEditPeer) {
          hostActions.append(createUiButton({
            label: 'Ubah',
            size: 'sm',
            variant: 'ghost',
            onClick: () => {
              popover.close(false);
              handlers.onEditPeer?.(host);
            },
          }));
        }
        if (handlers.onRemovePeer) {
          if (confirmRemoveHostId === host.id) {
            hostActions.append(
              createUiButton({
                label: 'Batal',
                size: 'sm',
                variant: 'ghost',
                onClick: () => { confirmRemoveHostId = null; refreshOpen(); },
              }),
              createUiButton({
                label: 'Ya, hapus',
                size: 'sm',
                variant: 'danger',
                onClick: async () => {
                  confirmRemoveHostId = null;
                  await handlers.onRemovePeer?.(host);
                  refreshOpen();
                },
              }),
            );
          } else {
            hostActions.append(createUiButton({
              label: 'Hapus',
              size: 'sm',
              variant: 'ghost',
              onClick: () => { confirmRemoveHostId = host.id; refreshOpen(); },
            }));
          }
        }
        hostRow.append(hostActions);
        parts.push(hostRow);
      } else {
        parts.push(item);
      }
    }

    if (handlers.onRefreshPeers && hosts.some(h => !h.isLocal)) {
      const refreshItem = createUiButton({
        variant: 'custom',
        className: 'popover-item',
        onClick: async () => {
          await handlers.onRefreshPeers?.();
          refreshOpen();
        },
      });
      refreshItem.append(createIcon('refresh', { size: 14 }), el('span', '', 'Segarkan status komputer'));
      parts.push(refreshItem);
    }

    parts.push(el('div', 'popover-divider'));
    parts.push(el('div', 'popover-section-label', `Perangkat (${activeCount} aktif)`));

    if (!devices.length) {
      parts.push(el('div', 'popover-status', 'Belum ada perangkat terdaftar.'));
    } else {
      for (const device of devices) {
        const row = el('div', 'remote-popover-device');
        const info = el('div', 'remote-popover-device-info');
        info.append(el('span', 'remote-popover-device-name', device.name), deviceBadge(device));
        const actions = el('div', 'remote-popover-device-actions');

        if (!device.revoked && device.locked) {
          actions.append(createUiButton({
            label: 'Buka kunci',
            size: 'sm',
            onClick: async () => {
              await handlers.onUnlockDevice(device.id);
              refreshOpen();
            },
          }));
        }
        if (!device.revoked && device.connected) {
          actions.append(createUiButton({
            label: 'Putuskan',
            size: 'sm',
            onClick: async () => {
              await handlers.onDisconnectDevice(device.id);
              refreshOpen();
            },
          }));
        }
        if (!device.revoked) {
          if (confirmRevokeId === device.id) {
            actions.append(
              createUiButton({ label: 'Batal', size: 'sm', variant: 'ghost', onClick: () => { confirmRevokeId = null; refreshOpen(); } }),
              createUiButton({
                label: 'Ya, cabut',
                size: 'sm',
                variant: 'danger',
                onClick: async () => {
                  confirmRevokeId = null;
                  await handlers.onRevokeDevice(device.id);
                  refreshOpen();
                },
              }),
            );
          } else {
            actions.append(createUiButton({
              label: 'Cabut',
              size: 'sm',
              variant: 'ghost',
              onClick: () => { confirmRevokeId = device.id; refreshOpen(); },
            }));
          }
        }

        row.append(info, actions);
        parts.push(row);
      }

      if (devices.some(d => d.connected && !d.revoked)) {
        parts.push(createUiButton({
          label: 'Putuskan semua',
          size: 'sm',
          variant: 'ghost',
          className: 'remote-popover-disconnect-all',
          onClick: async () => {
            await handlers.onDisconnectAll();
            refreshOpen();
          },
        }));
      }
    }

    if (handlers.onConnectPeer || handlers.onOpenRemoteSettings) {
      parts.push(el('div', 'popover-divider'));
    }
    if (handlers.onConnectPeer) {
      const connectItem = createUiButton({
        variant: 'custom',
        className: 'popover-item',
        onClick: () => {
          popover.close(false);
          handlers.onConnectPeer?.();
        },
      });
      connectItem.append(createIcon('plus', { size: 14 }), el('span', '', 'Hubungkan ke Mac lain…'));
      parts.push(connectItem);
    }
    if (handlers.onOpenRemoteSettings) {
      const settingsItem = createUiButton({
        variant: 'custom',
        className: 'popover-item',
        onClick: () => {
          popover.close(false);
          handlers.onOpenRemoteSettings?.();
        },
      });
      settingsItem.append(createIcon('settings', { size: 14 }), el('span', '', 'Pengaturan Remote'));
      parts.push(settingsItem);
    }

    container.replaceChildren(...parts);
  }

  function refreshOpen(): void {
    render();
    if (!openState || !contentRoot) return;
    renderPopoverContent(contentRoot);
  }

  function openPopover(): void {
    confirmRevokeId = null;
    confirmRemoveHostId = null;
    openState = true;
    const container = el('div', 'remote-popover-content');
    contentRoot = container;
    renderPopoverContent(container);
    popover.openCustom({
      anchor: trigger,
      className: 'remote-popover',
      content: container,
      role: 'dialog',
      label: 'Pilih komputer dan kelola perangkat Remote',
      onClose: () => {
        openState = false;
        confirmRevokeId = null;
        confirmRemoveHostId = null;
        contentRoot = null;
      },
    });
  }

  trigger.addEventListener('click', () => {
    if (openState) {
      popover.close(true);
    } else {
      openPopover();
    }
  });

  function render(): void {
    const visible = handlers.isVisible();
    slot.hidden = !visible;
    if (!visible) {
      if (openState) popover.close(false);
      return;
    }
    const hosts = handlers.listHosts();
    const activeHost = hosts.find(h => h.id === handlers.getActiveHostId()) ?? hosts[0];
    const status: HostConnectionStatus = activeHost?.status ?? 'local';
    triggerDot.className = `remote-status-dot is-${status}`;
    triggerName.textContent = activeHost?.name ?? 'Komputer ini';
    const count = handlers.activeDeviceCount();
    countBadge.textContent = String(count);
    countBadge.hidden = count === 0 && hosts.length <= 1;
    trigger.title = `${triggerName.textContent} · ${STATUS_LABELS[status]} · ${count} perangkat aktif`;
  }

  render();
  return { el: slot, trigger, render, close: () => popover.close(false) };
}
