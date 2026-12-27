// Stage 4: Pengaturan → Remote page reusing StasiunAI settings cards, switches, inputs, and buttons.
import { renderSVG } from 'uqr';
import {
  TAILSCALE_FUNNEL_DOCS_URL,
  buildRemoteSideChatPrompt,
  tailscaleFunnelGuideCommand,
} from '../core/remote/tailscale.js';
import { isValidPin } from '../core/remote/crypto.js';
import { PIN_LENGTH, type RemoteDeviceRecord, type RemoteSettingsState, type TailscaleStatus } from '../core/remote/types.js';
import { createIcon } from './icons.js';
import { createUiButton, createUiInput, createUiSwitch } from './primitives.js';
import { settingsSection } from './settings-section.js';
import { setButtonBusy } from './spinner.js';

export interface PendingPairingRequest {
  challengeId: string;
  deviceName: string;
  expiresAt: number;
}

export interface PairingPreview {
  id: string;
  qrPayload: string;
  pairingUrl?: string;
  expiresAt: number;
  hostUrl: string;
}

export interface RemoteSettingsHandlers {
  getState: () => RemoteSettingsState;
  getTailscaleStatus: () => Promise<TailscaleStatus>;
  onTestConnection?: () => Promise<{ ok: boolean; message: string }>;
  onSetEnabled: (enabled: boolean) => Promise<{ state: RemoteSettingsState; localAccessPreserved: true }>;
  onUpdate: (patch: Partial<Pick<RemoteSettingsState, 'hostName' | 'launchAtLogin' | 'keepAliveOnClose'>>) => Promise<RemoteSettingsState>;
  hasPin: () => boolean;
  onSetPin: (pin: string) => Promise<void>;
  onCreatePairingChallenge: () => Promise<PairingPreview>;
  getPendingPairing?: () => PendingPairingRequest | null;
  onApprovePairing?: (challengeId: string) => Promise<void>;
  onRejectPairing?: (challengeId: string) => Promise<void>;
  listDevices: () => RemoteDeviceRecord[];
  onDisconnectDevice: (deviceId: string) => Promise<void>;
  onDisconnectAll: () => Promise<void>;
  onRevokeDevice: (deviceId: string) => Promise<void>;
  onUnlockDevice: (deviceId: string) => Promise<void>;
  onOpenSideChat?: (prompt: string) => void;
  localPort?: number;
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className = '', text = ''): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

function rowMeta(labelText: string, descText = ''): HTMLElement {
  const meta = el('div', 'settings-row-meta');
  meta.append(el('span', 'form-label', labelText));
  if (descText) meta.append(el('span', 'settings-row-desc', descText));
  return meta;
}

function settingsRow(className: string, meta: HTMLElement, ...trailing: HTMLElement[]): HTMLElement {
  const row = el('div', `form-field settings-row ${className}`.trim());
  row.append(meta, ...trailing);
  return row;
}

function formatExpiry(expiresAt: number): string {
  const date = new Date(expiresAt);
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
}

function statusChip(label: string, tone: 'ok' | 'warn' | 'danger' | 'muted'): HTMLElement {
  const chip = el('span', `remote-status-chip is-${tone}`, label);
  return chip;
}

function checkIndicator(ok: boolean, okLabel: string, failLabel: string): HTMLElement {
  const wrap = el('span', `remote-check-state ${ok ? 'is-ok' : 'is-warn'}`);
  wrap.append(createIcon(ok ? 'check-circle' : 'alert-circle', { size: 14 }), el('span', '', ok ? okLabel : failLabel));
  return wrap;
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

function createCopyControl(label: string, value: string, successLabel: string): HTMLElement {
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

export function createRemoteSettings(handlers: RemoteSettingsHandlers) {
  const root = el('div', 'settings-page settings-remote');
  let latestTailscale: TailscaleStatus = {
    installed: false,
    loggedIn: false,
    backendState: 'Unknown',
    dnsName: null,
    funnelEnabled: false,
    funnelUrl: null,
    binaryPath: null,
  };
  let activePairing: PairingPreview | null = null;
  let noticeText = '';
  let noticeTone: 'info' | 'error' = 'info';
  let confirmRevokeId: string | null = null;
  let checkSeq = 0;

  function setNotice(text: string, tone: 'info' | 'error' = 'info'): void {
    noticeText = text;
    noticeTone = tone;
    render();
  }

  function buildAccessSection(state: RemoteSettingsState): HTMLElement {
    const enableSwitch = createUiSwitch({
      id: 'remote-enabled',
      ariaLabel: 'Aktifkan akses Remote',
      checked: state.enabled,
      onChange: async (checked) => {
        enableSwitch.disabled = true;
        try {
          await handlers.onSetEnabled(checked);
          setNotice(
            checked
              ? 'Remote diaktifkan. Pastikan Tailscale Funnel dan PIN host sudah siap.'
              : 'Remote dimatikan. Akses internet ditutup; akses lokal tetap aktif.',
          );
        } catch (error) {
          setNotice(error instanceof Error ? error.message : 'Gagal mengubah status Remote.', 'error');
        }
      },
    });

    const loginSwitch = createUiSwitch({
      id: 'remote-launch-login',
      ariaLabel: 'Jalankan saat login',
      checked: state.launchAtLogin,
      onChange: async (checked) => {
        loginSwitch.disabled = true;
        try {
          await handlers.onUpdate({ launchAtLogin: checked });
          render();
        } catch (error) {
          setNotice(error instanceof Error ? error.message : 'Gagal menyimpan opsi login.', 'error');
        }
      },
    });

    const keepAliveSwitch = createUiSwitch({
      id: 'remote-keep-alive',
      ariaLabel: 'Tetap aktif saat jendela ditutup',
      checked: state.keepAliveOnClose,
      onChange: async (checked) => {
        keepAliveSwitch.disabled = true;
        try {
          await handlers.onUpdate({ keepAliveOnClose: checked });
          render();
        } catch (error) {
          setNotice(error instanceof Error ? error.message : 'Gagal menyimpan opsi latar belakang.', 'error');
        }
      },
    });

    const hostInput = createUiInput({
      id: 'remote-host-name',
      placeholder: 'MacBook Pro Rumah',
      value: state.hostName,
    });
    const saveNameBtn = createUiButton({
      label: 'Simpan nama',
      size: 'sm',
      onClick: async () => {
        setButtonBusy(saveNameBtn, true, 'Menyimpan…');
        try {
          await handlers.onUpdate({ hostName: hostInput.value.trim() || state.hostName });
          setNotice('Nama komputer diperbarui.');
        } catch (error) {
          setNotice(error instanceof Error ? error.message : 'Gagal menyimpan nama komputer.', 'error');
        } finally {
          setButtonBusy(saveNameBtn, false);
        }
      },
    });

    const nameActions = el('div', 'settings-remote-inline');
    nameActions.append(hostInput.el, saveNameBtn);

    return settingsSection(
      'Akses Remote',
      'Remote mati secara default. Mematikan Remote menutup akses internet tanpa mengganggu sesi lokal.',
      settingsRow(
        'settings-remote-row',
        rowMeta('Aktifkan Remote', state.enabled ? 'Siap menerima perangkat terpasang lewat PIN.' : 'Hanya akses lokal yang aktif.'),
        enableSwitch.el,
      ),
      settingsRow(
        'settings-remote-row',
        rowMeta('Jalankan saat login', 'Muat layanan latar belakang saat login macOS.'),
        loginSwitch.el,
      ),
      settingsRow(
        'settings-remote-row',
        rowMeta('Tetap aktif saat jendela ditutup', 'Pekerjaan agen tetap berjalan dan bisa dipantau dari HP.'),
        keepAliveSwitch.el,
      ),
      settingsRow(
        'settings-remote-row',
        rowMeta('Nama komputer', 'Ditampilkan di pemilih komputer pada sidebar.'),
        nameActions,
      ),
    );
  }

  function buildTailscaleSection(state: RemoteSettingsState): HTMLElement {
    const port = handlers.localPort ?? 4173;
    const guideCmd = tailscaleFunnelGuideCommand(port);
    const docsLink = el('a', 'remote-docs-link', 'Panduan resmi Tailscale Funnel');
    docsLink.href = TAILSCALE_FUNNEL_DOCS_URL;
    docsLink.target = '_blank';
    docsLink.rel = 'noopener noreferrer';

    const funnelDesc = el('span', 'settings-row-desc');
    funnelDesc.append('Jalankan manual setelah login resmi dan tinjauan autentikasi: ', el('code', 'remote-code', guideCmd), ' · ', docsLink);

    const funnelMeta = el('div', 'settings-row-meta');
    funnelMeta.append(el('span', 'form-label', 'Aktivasi Funnel'), funnelDesc);

    const urlValue = latestTailscale.funnelUrl ?? state.funnelUrl ?? 'Belum tersedia';
    const recheckBtn = createUiButton({
      label: 'Periksa ulang',
      size: 'sm',
      onClick: async () => {
        setButtonBusy(recheckBtn, true, 'Memeriksa…');
        await refreshTailscale();
      },
    });
    const testBtn = createUiButton({
      label: 'Tes koneksi',
      size: 'sm',
      onClick: async () => {
        if (!handlers.onTestConnection) return;
        setButtonBusy(testBtn, true, 'Menguji…');
        try {
          const result = await handlers.onTestConnection();
          setNotice(result.message, result.ok ? 'info' : 'error');
        } catch (error) {
          setNotice(error instanceof Error ? error.message : 'Tes koneksi gagal.', 'error');
        } finally {
          setButtonBusy(testBtn, false);
        }
      },
    });
    testBtn.disabled = !handlers.onTestConnection;
    const sideChatBtn = createUiButton({
      label: 'Bantuan Side chat',
      size: 'sm',
      variant: 'ghost',
      onClick: () => {
        if (!handlers.onOpenSideChat) return;
        const prompt = buildRemoteSideChatPrompt({
          hostName: state.hostName,
          tailscale: latestTailscale,
          remoteEnabled: state.enabled,
          launchAtLogin: state.launchAtLogin,
        });
        handlers.onOpenSideChat(prompt);
      },
    });
    sideChatBtn.disabled = !handlers.onOpenSideChat;
    const actions = el('div', 'settings-remote-actions');
    actions.append(recheckBtn, testBtn, sideChatBtn);

    return settingsSection(
      'Tailscale & Funnel',
      'Login Tailscale dilakukan langsung oleh Anda. Tidak ada rahasia yang dikirim ke Side chat.',
      settingsRow(
        'settings-remote-row',
        rowMeta('Tailscale terpasang', latestTailscale.binaryPath ?? 'Pasang dari tailscale.com lalu periksa ulang.'),
        checkIndicator(latestTailscale.installed, 'Terpasang', 'Belum ada'),
      ),
      settingsRow(
        'settings-remote-row',
        rowMeta('Login resmi Tailscale', `Status backend: ${latestTailscale.backendState}`),
        checkIndicator(latestTailscale.loggedIn, 'Sudah login', 'Belum login'),
      ),
      settingsRow(
        'settings-remote-row',
        funnelMeta,
        checkIndicator(latestTailscale.funnelEnabled, 'Aktif', 'Belum aktif'),
      ),
      settingsRow(
        'settings-remote-row',
        rowMeta('URL HTTPS publik', 'URL saja tidak membuka data, terminal, atau percobaan PIN.'),
        el('code', 'remote-code remote-url', urlValue),
      ),
      settingsRow(
        'settings-remote-row',
        rowMeta('Verifikasi & bantuan', 'Pulihkan koneksi otomatis setelah login tanpa scan ulang.'),
        actions,
      ),
    );
  }

  function buildPairingSection(): HTMLElement {
    const pinInput = createUiInput({
      id: 'remote-pin',
      type: 'password',
      placeholder: `${PIN_LENGTH} digit angka`,
      ariaLabel: 'PIN host 6 digit',
    });
    pinInput.input.inputMode = 'numeric';
    pinInput.input.maxLength = PIN_LENGTH;
    pinInput.input.autocomplete = 'new-password';

    const savePinBtn = createUiButton({
      label: handlers.hasPin() ? 'Ganti PIN' : 'Simpan PIN',
      size: 'sm',
      onClick: async () => {
        const pin = pinInput.value.trim();
        if (!isValidPin(pin)) {
          setNotice(`PIN harus tepat ${PIN_LENGTH} digit angka.`, 'error');
          return;
        }
        setButtonBusy(savePinBtn, true, 'Menyimpan…');
        try {
          await handlers.onSetPin(pin);
          pinInput.value = '';
          setNotice('PIN host 6 digit disimpan sebagai hash aman.');
        } catch (error) {
          setNotice(error instanceof Error ? error.message : 'Gagal menyimpan PIN.', 'error');
        } finally {
          setButtonBusy(savePinBtn, false);
        }
      },
    });
    const pinActions = el('div', 'settings-remote-inline');
    pinActions.append(pinInput.el, savePinBtn);

    const qrBtn = createUiButton({
      label: 'Buat QR pairing',
      size: 'sm',
      variant: 'primary',
      onClick: async () => {
        setButtonBusy(qrBtn, true, 'Membuat…');
        try {
          activePairing = await handlers.onCreatePairingChallenge();
          setNotice('QR sekali pakai dibuat. Setujui perangkat di sini setelah dipindai.');
        } catch (error) {
          setNotice(error instanceof Error ? error.message : 'Gagal membuat QR pairing.', 'error');
        } finally {
          setButtonBusy(qrBtn, false);
        }
      },
    });

    const rows: HTMLElement[] = [
      settingsRow(
        'settings-remote-row',
        rowMeta('PIN 6 digit host', handlers.hasPin() ? 'Sudah diatur. Dipakai semua perangkat terdaftar.' : 'Wajib diatur sebelum perangkat bisa masuk.'),
        pinActions,
      ),
      settingsRow(
        'settings-remote-row',
        rowMeta('QR sekali pakai', 'Kedaluwarsa otomatis dan wajib disetujui dari komputer ini.'),
        qrBtn,
      ),
    ];

    if (activePairing) {
      const qrBox = el('div', 'form-field settings-remote-qr-box');
      const qrImg = document.createElement('img');
      qrImg.className = 'settings-remote-qr';
      qrImg.alt = 'QR pairing StasiunAI';
      const qrTarget = activePairing.pairingUrl ?? activePairing.qrPayload;
      qrImg.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(renderSVG(qrTarget, { border: 3, pixelSize: 6 }))}`;
      const qrMeta = el('div', 'settings-row-meta');
      const qrCopyActions = el('div', 'settings-remote-actions');
      if (activePairing.pairingUrl) {
        qrCopyActions.append(createCopyControl('Salin link pairing', activePairing.pairingUrl, 'Link disalin'));
      }
      qrCopyActions.append(createCopyControl('Salin JSON QR', activePairing.qrPayload, 'JSON disalin'));
      qrMeta.append(
        el('span', 'form-label', 'Pindai QR ini dari kamera HP atau tempel link di browser'),
        el('span', 'settings-row-desc', `Berlaku hingga ${formatExpiry(activePairing.expiresAt)} · ${activePairing.hostUrl}`),
        qrCopyActions,
      );
      qrBox.append(qrImg, qrMeta);
      rows.push(qrBox);
    }

    const pending = handlers.getPendingPairing?.() ?? null;
    if (pending) {
      const approveBtn = createUiButton({
        label: 'Setujui',
        size: 'sm',
        variant: 'primary',
        onClick: async () => {
          await handlers.onApprovePairing?.(pending.challengeId);
          activePairing = null;
          setNotice(`Perangkat "${pending.deviceName}" disetujui.`);
        },
      });
      const rejectBtn = createUiButton({
        label: 'Tolak',
        size: 'sm',
        variant: 'ghost',
        onClick: async () => {
          await handlers.onRejectPairing?.(pending.challengeId);
          setNotice(`Permintaan pairing "${pending.deviceName}" ditolak.`);
        },
      });
      const pendingActions = el('div', 'settings-remote-actions');
      pendingActions.append(rejectBtn, approveBtn);
      rows.push(settingsRow(
        'settings-remote-pending',
        rowMeta(`Permintaan masuk: ${pending.deviceName}`, `Kedaluwarsa ${formatExpiry(pending.expiresAt)}`),
        pendingActions,
      ));
    }

    return settingsSection('Pairing QR & PIN host', 'Tiga kali salah PIN mengunci perangkat tersebut sampai dibuka di sini.', ...rows);
  }

  function buildDevicesSection(): HTMLElement {
    const devices = handlers.listDevices();
    if (!devices.length) {
      return settingsSection(
        'Perangkat terdaftar',
        'Putuskan meminta PIN ulang. Cabut mewajibkan pairing QR baru.',
        settingsRow('settings-remote-row', rowMeta('Belum ada perangkat terdaftar', 'Buat QR pairing untuk menambahkan HP atau browser lain.')),
      );
    }

    const rows: HTMLElement[] = devices.map((device) => {
      const chip = device.revoked
        ? statusChip('Dicabut', 'muted')
        : device.locked
          ? statusChip('Terkunci', 'danger')
          : device.connected
            ? statusChip('Aktif', 'ok')
            : statusChip('Terputus', 'warn');

      const actions = el('div', 'settings-remote-actions');
      if (!device.revoked && device.locked) {
        actions.append(createUiButton({
          label: 'Buka kunci',
          size: 'sm',
          onClick: async () => {
            await handlers.onUnlockDevice(device.id);
            setNotice(`Kunci "${device.name}" dibuka.`);
          },
        }));
      }
      if (!device.revoked && device.connected) {
        actions.append(createUiButton({
          label: 'Putuskan',
          size: 'sm',
          onClick: async () => {
            await handlers.onDisconnectDevice(device.id);
            setNotice(`"${device.name}" diputuskan. Pekerjaan agen tetap berjalan.`);
          },
        }));
      }
      if (!device.revoked) {
        if (confirmRevokeId === device.id) {
          actions.append(
            createUiButton({ label: 'Batal', size: 'sm', variant: 'ghost', onClick: () => { confirmRevokeId = null; render(); } }),
            createUiButton({
              label: 'Ya, cabut',
              size: 'sm',
              variant: 'danger',
              onClick: async () => {
                confirmRevokeId = null;
                await handlers.onRevokeDevice(device.id);
                setNotice(`Akses "${device.name}" dicabut.`);
              },
            }),
          );
        } else {
          actions.append(createUiButton({
            label: 'Cabut',
            size: 'sm',
            variant: 'ghost',
            onClick: () => { confirmRevokeId = device.id; render(); },
          }));
        }
      }

      const meta = rowMeta(device.name, device.locked ? '3 kali salah PIN' : `Terakhir aktif: ${formatExpiry(device.lastSeenAt)}`);
      meta.append(chip);
      return settingsRow('settings-remote-device', meta, actions);
    });

    if (devices.some(d => d.connected && !d.revoked)) {
      rows.push(settingsRow(
        'settings-remote-row',
        rowMeta('Putuskan semua perangkat', 'Semua sesi remote diakhiri sampai PIN dimasukkan lagi.'),
        createUiButton({
          label: 'Putuskan semua',
          size: 'sm',
          onClick: async () => {
            await handlers.onDisconnectAll();
            setNotice('Semua perangkat remote diputuskan. Pekerjaan agen tetap berjalan.');
          },
        }),
      ));
    }

    return settingsSection('Perangkat terdaftar', 'Putuskan meminta PIN ulang. Cabut mewajibkan pairing QR baru.', ...rows);
  }

  function render(): void {
    const state = handlers.getState();
    const parts: HTMLElement[] = [];
    if (noticeText) {
      const notice = el('p', `settings-remote-notice ${noticeTone === 'error' ? 'is-error' : ''}`.trim(), noticeText);
      notice.setAttribute('role', noticeTone === 'error' ? 'alert' : 'status');
      parts.push(notice);
    }
    parts.push(buildAccessSection(state), buildTailscaleSection(state), buildPairingSection(), buildDevicesSection());
    root.replaceChildren(...parts);
  }

  async function refreshTailscale(): Promise<void> {
    const seq = ++checkSeq;
    try {
      const status = await handlers.getTailscaleStatus();
      if (seq !== checkSeq) return;
      latestTailscale = status;
    } catch {
      if (seq !== checkSeq) return;
      latestTailscale = { ...latestTailscale, error: 'Gagal memeriksa Tailscale.' };
    }
    render();
  }

  async function show(): Promise<void> {
    render();
    await refreshTailscale();
  }

  return { el: root, show, refresh: render };
}
