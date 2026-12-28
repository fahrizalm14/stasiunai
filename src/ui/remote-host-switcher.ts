// Stage 5: compact computer switcher + active device counter mounted near Settings in the sidebar.
import type { HostConnectionStatus, RemoteDeviceRecord, RemoteHostProfile } from '../core/remote/types.js';
import { createIcon } from './icons.js';
import { createPopover } from './popover.js';
import { createUiButton } from './primitives.js';
import { deviceActions, deviceChip, el } from './remote-parts.js';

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
  onRemoveDevice: (deviceId: string) => Promise<void> | void;
  onUnlockDevice: (deviceId: string) => Promise<void> | void;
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

function statusDot(status: HostConnectionStatus): HTMLElement {
  const dot = el('span', `remote-status-dot is-${status}`);
  dot.setAttribute('aria-hidden', 'true');
  return dot;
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
    className: 'sidebar-footer-btn remote-host-switcher-btn',
    ariaLabel: 'Pilih komputer dan kelola perangkat Remote',
  });
  trigger.setAttribute('aria-haspopup', 'dialog');
  trigger.setAttribute('aria-expanded', 'false');

  // The icon stays in the collapsed rail, so it carries the status dot.
  const lead = el('div', 'remote-host-icon');
  const triggerDot = statusDot('local');
  lead.append(createIcon('monitor', { size: 16 }), triggerDot);
  const triggerName = el('span', 'remote-host-switcher-name', 'Komputer ini');
  const countBadge = el('span', 'remote-host-device-count', '0');
  countBadge.title = 'Jumlah perangkat remote aktif';
  trigger.append(lead, triggerName, countBadge);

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
      if (isCurrent) item.append(createIcon('check', { size: 14, className: 'popover-check' }));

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
      refreshItem.append(createIcon('refresh', { size: 14, className: 'popover-item-icon' }), el('span', '', 'Segarkan status komputer'));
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
        info.append(el('span', 'remote-popover-device-name', device.name), deviceChip(device));
        const actions = el('div', 'remote-popover-device-actions');
        const buttons = deviceActions(device, {
          confirming: confirmRevokeId === device.id,
          setConfirming(confirming) {
            confirmRevokeId = confirming ? device.id : null;
            refreshOpen();
          },
          async onUnlock() {
            await handlers.onUnlockDevice(device.id);
            refreshOpen();
          },
          async onDisconnect() {
            await handlers.onDisconnectDevice(device.id);
            refreshOpen();
          },
          async onRevoke() {
            confirmRevokeId = null;
            await handlers.onRevokeDevice(device.id);
            refreshOpen();
          },
          async onRemove() {
            await handlers.onRemoveDevice(device.id);
            refreshOpen();
          },
        });
        actions.append(...buttons);

        row.append(info);
        if (buttons.length) row.append(actions);
        parts.push(row);
      }

      if (devices.some(d => d.connected && !d.revoked)) {
        const disconnectAll = createUiButton({
          variant: 'custom',
          className: 'popover-item',
          onClick: async () => {
            await handlers.onDisconnectAll();
            refreshOpen();
          },
        });
        disconnectAll.append(createIcon('x', { size: 14, className: 'popover-item-icon' }), el('span', '', 'Putuskan semua'));
        parts.push(disconnectAll);
      }
    }

    if (handlers.onOpenRemoteSettings) parts.push(el('div', 'popover-divider'));
    if (handlers.onOpenRemoteSettings) {
      const settingsItem = createUiButton({
        variant: 'custom',
        className: 'popover-item',
        onClick: () => {
          popover.close(false);
          handlers.onOpenRemoteSettings?.();
        },
      });
      settingsItem.append(createIcon('settings', { size: 14, className: 'popover-item-icon' }), el('span', '', 'Pengaturan Remote'));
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
