// Phone notification permission UI and pending-chat navigation across PIN re-authentication.
import { isSafeChatId, OPEN_CHAT_MESSAGE_TYPE } from '../pwa/push-rules.js';
import { createIcon } from './icons.js';
import { createUiButton, createUiElement } from './primitives.js';
import type { StorageLike } from './remote-browser-storage.js';

export type RemoteNotificationPermission = 'unsupported' | 'default' | 'granted' | 'denied';

export interface NotificationEnv {
  isSecureContext?: boolean;
  hasServiceWorker?: boolean;
  Notification?: {
    permission: NotificationPermission;
    requestPermission: () => Promise<NotificationPermission>;
  };
}

export function pendingChatStorageKey(origin: string): string {
  return `stasiunai:remote:pending-chat:${origin}`;
}

export function consumeChatIdFromLocation(win: {
  location: { search: string; pathname?: string; hash?: string };
  history?: { replaceState?: (data: unknown, unused: string, url?: string | URL | null) => void };
}): string | null {
  try {
    const params = new URLSearchParams(win.location.search);
    const raw = params.get('chat');
    if (!raw) return null;
    params.delete('chat');
    const rest = params.toString();
    const nextUrl = `${win.location.pathname ?? '/'}${rest ? `?${rest}` : ''}${win.location.hash ?? ''}`;
    win.history?.replaceState?.(null, '', nextUrl);
    return isSafeChatId(raw) ? raw : null;
  } catch {
    return null;
  }
}

export function createPendingChatStore(origin: string, sessionStore: StorageLike) {
  const key = pendingChatStorageKey(origin);
  let pending: string | null = null;

  return {
    get(): string | null {
      if (pending) return pending;
      try {
        const raw = sessionStore.getItem(key);
        if (isSafeChatId(raw)) {
          pending = raw;
          return pending;
        }
      } catch {
        // Ignore private-mode storage errors.
      }
      return null;
    },
    set(conversationId: string): void {
      if (!isSafeChatId(conversationId)) return;
      pending = conversationId;
      try { sessionStore.setItem(key, conversationId); } catch { /* ignore */ }
    },
    clear(): void {
      pending = null;
      try { sessionStore.removeItem(key); } catch { /* ignore */ }
    },
  };
}

export function readNotificationPermission(env?: NotificationEnv): RemoteNotificationPermission {
  const secure = env?.isSecureContext ?? (typeof window !== 'undefined' ? window.isSecureContext : false);
  const hasSw = env?.hasServiceWorker ?? (typeof navigator !== 'undefined' && 'serviceWorker' in navigator);
  const notif = env && 'Notification' in env
    ? env.Notification
    : typeof Notification !== 'undefined' ? Notification : undefined;
  if (!secure || !hasSw || !notif) return 'unsupported';
  return notif.permission;
}

export function isOpenChatMessage(data: unknown): data is { type: string; conversationId: string } {
  if (typeof data !== 'object' || data === null) return false;
  const record = data as Record<string, unknown>;
  return record.type === OPEN_CHAT_MESSAGE_TYPE && isSafeChatId(record.conversationId);
}

const DENIED_STEPS = [
  'Buka setelan situs di browser HP (ikon gembok atau info di bilah alamat).',
  'Pilih menu Izin atau Notifikasi.',
  'Ubah status Notifikasi menjadi Izinkan.',
  'Muat ulang halaman StasiunAI Remote.',
];

export interface RemoteNotificationControlOptions {
  env?: NotificationEnv;
  onNotice?: (message: string, tone?: 'info' | 'error') => void;
}

export function createRemoteNotificationControl(options: RemoteNotificationControlOptions = {}) {
  const env = options.env;
  const notifApi = () => env && 'Notification' in env
    ? env.Notification
    : typeof Notification !== 'undefined' ? Notification : undefined;

  const button = createUiButton({
    variant: 'custom',
    className: 'sidebar-nav-btn remote-notify-btn',
    icon: 'bell',
    iconSize: 16,
    label: 'Aktifkan notifikasi',
    onClick: () => void handleClick(),
  });

  const dialog = createUiElement('dialog', 'remote-artifact remote-notify-modal');
  const header = createUiElement('header', 'remote-diff-header');
  const heading = createUiElement('h2', '', 'Notifikasi di HP');
  heading.id = 'remote-notify-title';
  dialog.setAttribute('aria-labelledby', heading.id);
  const closeBtn = createUiButton({ label: 'Tutup', size: 'sm', icon: 'x', onClick: close });
  header.append(heading, closeBtn);

  const body = createUiElement('div', 'remote-artifact-body remote-notify-body');
  dialog.append(header, body);

  function close(): void {
    if (dialog.open) dialog.close();
  }

  function showInfo(titleText: string, paragraphs: string[], steps?: string[]): void {
    heading.textContent = titleText;
    const nodes: HTMLElement[] = paragraphs.map(text => createUiElement('p', '', text));
    if (steps?.length) {
      const list = createUiElement('ol', 'remote-notify-steps');
      for (const step of steps) list.append(createUiElement('li', '', step));
      nodes.push(list);
    }
    body.replaceChildren(...nodes);
    if (!dialog.open) dialog.showModal();
  }

  function setButtonLabel(label: string, state: RemoteNotificationPermission): void {
    button.setAttribute('aria-label', label);
    button.title = label;
    button.dataset.permission = state;
    const iconName = state === 'denied' || state === 'unsupported' ? 'bell-off' : 'bell';
    const labelEl = createUiElement('span', 'ui-btn-label', label);
    button.replaceChildren(createIcon(iconName, { size: 16, className: 'ui-btn-icon' }), labelEl);
  }

  function sync(): RemoteNotificationPermission {
    const permission = readNotificationPermission(env);
    if (permission === 'granted') {
      setButtonLabel('Notifikasi aktif', permission);
    } else if (permission === 'denied') {
      setButtonLabel('Notifikasi diblokir', permission);
    } else if (permission === 'unsupported') {
      setButtonLabel('Notifikasi tidak tersedia', permission);
    } else {
      setButtonLabel('Aktifkan notifikasi', permission);
    }
    return permission;
  }

  async function handleClick(): Promise<void> {
    const permission = sync();
    if (permission === 'unsupported') {
      showInfo('Notifikasi tidak tersedia', [
        'Notifikasi memerlukan koneksi HTTPS yang aman dan browser yang mendukung Service Worker serta Notification API.',
      ]);
      return;
    }
    if (permission === 'denied') {
      showInfo('Izin notifikasi diblokir', [
        'Izin notifikasi untuk halaman ini pernah ditolak di browser HP. Aktifkan kembali lewat langkah berikut:',
      ], DENIED_STEPS);
      return;
    }
    if (permission === 'granted') {
      showInfo('Izin notifikasi aktif', [
        'Browser HP sudah mengizinkan notifikasi dari StasiunAI.',
        'Pengiriman push otomatis saat aplikasi ditutup akan aktif setelah layanan Web Push di Mac disiapkan.',
      ]);
      return;
    }
    const api = notifApi();
    if (!api) return;
    button.disabled = true;
    try {
      const next = await api.requestPermission();
      sync();
      if (next === 'granted') {
        options.onNotice?.(
          'Izin notifikasi aktif. Push saat aplikasi ditutup menunggu layanan Web Push di Mac.',
          'info',
        );
      } else if (next === 'denied') {
        showInfo('Izin notifikasi diblokir', [
          'Browser menolak izin notifikasi. Jika ingin menyalakannya lagi nanti, ikuti langkah berikut:',
        ], DENIED_STEPS);
      }
    } finally {
      button.disabled = false;
    }
  }

  sync();

  return { button, dialog, sync, close };
}
