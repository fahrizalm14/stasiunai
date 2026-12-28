// Shared building blocks of the Remote pages: rows, status chips, device actions and the copy button.
import type { RemoteDeviceRecord } from '../core/remote/types.js';
import { createUiButton } from './primitives.js';

export type RemoteChipTone = 'ok' | 'warn' | 'danger' | 'muted';

export function el<K extends keyof HTMLElementTagNameMap>(tag: K, className = '', text = ''): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

export function rowMeta(labelText: string, descText = ''): HTMLElement {
  const meta = el('div', 'settings-row-meta');
  meta.append(el('span', 'form-label', labelText));
  if (descText) meta.append(el('span', 'settings-row-desc', descText));
  return meta;
}

export function settingsRow(meta: HTMLElement, ...trailing: HTMLElement[]): HTMLElement {
  const row = el('div', 'form-field settings-row settings-remote-row');
  row.append(meta, ...trailing);
  return row;
}

export function formatClock(timestamp: number): string {
  const date = new Date(timestamp);
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
}

/** The one status look of every Remote surface: settings rows and the sidebar popover. */
export function statusChip(label: string, tone: RemoteChipTone): HTMLElement {
  return el('span', `remote-status-chip is-${tone}`, label);
}

export function deviceChip(device: RemoteDeviceRecord): HTMLElement {
  if (device.revoked) return statusChip('Dicabut', 'muted');
  if (device.locked) return statusChip('Terkunci', 'danger');
  return device.connected ? statusChip('Aktif', 'ok') : statusChip('Terputus', 'muted');
}

export interface DeviceActionHandlers {
  /** The device whose "Cabut" button currently asks for confirmation. */
  confirming: boolean;
  setConfirming: (confirming: boolean) => void;
  onUnlock: () => Promise<void> | void;
  onDisconnect: () => Promise<void> | void;
  onRevoke: () => Promise<void> | void;
  onRemove: () => Promise<void> | void;
}

/** Buttons of one paired device; a revoked device can only be removed from the list. */
export function deviceActions(device: RemoteDeviceRecord, handlers: DeviceActionHandlers): HTMLButtonElement[] {
  if (device.revoked) {
    return [createUiButton({ label: 'Hapus', size: 'sm', variant: 'ghost', onClick: () => handlers.onRemove() })];
  }
  if (handlers.confirming) {
    return [
      createUiButton({ label: 'Batal', size: 'sm', variant: 'ghost', onClick: () => handlers.setConfirming(false) }),
      createUiButton({ label: 'Ya, cabut', size: 'sm', variant: 'danger', onClick: () => handlers.onRevoke() }),
    ];
  }
  const buttons: HTMLButtonElement[] = [];
  if (device.locked) buttons.push(createUiButton({ label: 'Buka kunci', size: 'sm', onClick: () => handlers.onUnlock() }));
  if (device.connected) buttons.push(createUiButton({ label: 'Putuskan', size: 'sm', onClick: () => handlers.onDisconnect() }));
  buttons.push(createUiButton({ label: 'Cabut', size: 'sm', variant: 'ghost', onClick: () => handlers.setConfirming(true) }));
  return buttons;
}

function legacyCopyText(text: string): boolean {
  const area = document.createElement('textarea');
  area.value = text;
  area.setAttribute('readonly', '');
  area.style.position = 'fixed';
  area.style.opacity = '0';
  area.style.pointerEvents = 'none';
  document.body.append(area);
  area.select();
  let ok = false;
  try {
    ok = document.execCommand('copy');
  } catch {
    ok = false;
  }
  area.remove();
  return ok;
}

async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall back to synchronous execCommand below.
  }
  return legacyCopyText(text);
}

export function createCopyControl(label: string, value: string, successLabel: string): HTMLElement {
  const wrap = el('span', 'remote-copy-control');
  const tip = el('span', 'remote-copy-tip');
  tip.setAttribute('role', 'status');
  tip.setAttribute('aria-live', 'polite');
  let resetTimer: ReturnType<typeof setTimeout> | null = null;
  let lastAnnouncement = '';

  const button = createUiButton({
    label,
    size: 'sm',
    variant: 'ghost',
    onClick: async () => {
      const ok = await copyText(value);
      const baseText = ok ? successLabel : 'Gagal menyalin';
      // Alternate trailing NBSP so screen readers re-announce identical repeated copies.
      const nextText = lastAnnouncement === baseText ? `${baseText}\u00A0` : baseText;
      lastAnnouncement = nextText;
      tip.textContent = nextText;
      tip.classList.add('is-visible');
      wrap.classList.add(ok ? 'is-copied' : 'is-error');
      if (resetTimer) clearTimeout(resetTimer);
      resetTimer = setTimeout(() => {
        tip.classList.remove('is-visible');
        wrap.classList.remove('is-copied', 'is-error');
      }, 2_200);
    },
  });
  wrap.append(button, tip);
  return wrap;
}
