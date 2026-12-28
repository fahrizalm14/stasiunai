// Stage 4: Pengaturan → Remote page reusing StasiunAI settings cards, switches, inputs, and buttons.
import { renderSVG } from 'uqr';
import {
  TAILSCALE_FUNNEL_DOCS_URL,
  buildRemoteSideChatPrompt,
  tailscaleFunnelGuideCommand,
} from '../core/remote/tailscale.js';
import { isValidPin } from '../core/remote/crypto.js';
import { PIN_LENGTH, type RemoteDeviceRecord, type RemoteSettingsState, type TailscaleStatus } from '../core/remote/types.js';
import { createUiButton, createUiInput, createUiSwitch } from './primitives.js';
import { createCopyControl, deviceActions, deviceChip, el, formatClock, rowMeta, settingsRow, statusChip } from './remote-parts.js';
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
  onRemoveDevice: (deviceId: string) => Promise<void>;
  onUnlockDevice: (deviceId: string) => Promise<void>;
  onOpenSideChat?: (prompt: string) => void;
  onConnectPeer?: () => void;
  localPort?: number;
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
  let renderedLiveKey = '';
  let tailscaleChecked = false;

  function setNotice(text: string, tone: 'info' | 'error' = 'info'): void {
    noticeText = text;
    noticeTone = tone;
    render();
  }

  /** Nothing is known about Tailscale until the first check answers. */
  function checkChip(ok: boolean, okLabel: string, failLabel: string): HTMLElement {
    if (!tailscaleChecked) return statusChip('Memeriksa…', 'muted');
    return statusChip(ok ? okLabel : failLabel, ok ? 'ok' : 'warn');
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
        rowMeta('Aktifkan Remote', state.enabled ? 'Siap menerima perangkat terpasang lewat PIN.' : 'Hanya akses lokal yang aktif.'),
        enableSwitch.el,
      ),
      settingsRow(
        rowMeta('Jalankan saat login', 'Muat layanan latar belakang saat login macOS.'),
        loginSwitch.el,
      ),
      settingsRow(
        rowMeta('Tetap aktif saat jendela ditutup', 'Pekerjaan agen tetap berjalan dan bisa dipantau dari HP.'),
        keepAliveSwitch.el,
      ),
      settingsRow(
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
    funnelDesc.append('Jalankan sekali di Terminal setelah login. ', docsLink);

    const funnelMeta = el('div', 'settings-row-meta');
    funnelMeta.append(el('span', 'form-label', 'Aktivasi Funnel'), funnelDesc, el('code', 'remote-code', guideCmd));

    const publicUrl = latestTailscale.funnelUrl ?? state.funnelUrl;
    const urlMeta = rowMeta('URL HTTPS publik', 'Buka alamat ini di browser HP. Tetap perlu pairing dan PIN.');
    urlMeta.append(publicUrl ? el('code', 'remote-code remote-url', publicUrl) : statusChip('Belum tersedia', 'muted'));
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
        rowMeta('Tailscale terpasang', latestTailscale.binaryPath ?? 'Pasang dari tailscale.com lalu periksa ulang.'),
        checkChip(latestTailscale.installed, 'Terpasang', 'Belum ada'),
      ),
      settingsRow(
        rowMeta('Login resmi Tailscale', `Status backend: ${latestTailscale.backendState}`),
        checkChip(latestTailscale.loggedIn, 'Sudah login', 'Belum login'),
      ),
      settingsRow(
        funnelMeta,
        checkChip(latestTailscale.funnelEnabled, 'Aktif', 'Belum aktif'),
      ),
      settingsRow(urlMeta, ...(publicUrl ? [createCopyControl('Salin', publicUrl, 'URL disalin')] : [])),
      settingsRow(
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
        rowMeta('PIN 6 digit host', handlers.hasPin() ? 'Sudah diatur. Dipakai semua perangkat terdaftar.' : 'Wajib diatur sebelum perangkat bisa masuk.'),
        pinActions,
      ),
      settingsRow(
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
        el('span', 'settings-row-desc', `Berlaku hingga ${formatClock(activePairing.expiresAt)} · ${activePairing.hostUrl}`),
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
          try {
            await handlers.onApprovePairing?.(pending.challengeId);
            activePairing = null;
            setNotice(`Perangkat "${pending.deviceName}" disetujui. Masukkan PIN di perangkat tersebut.`);
          } catch (error) {
            setNotice(error instanceof Error ? error.message : 'Gagal menyetujui perangkat.', 'error');
          }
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
        rowMeta(`Permintaan masuk: ${pending.deviceName}`, `Kedaluwarsa ${formatClock(pending.expiresAt)}`),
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
        'Putuskan meminta PIN ulang. Cabut mewajibkan pairing QR baru, lalu perangkat bisa dihapus dari daftar.',
        settingsRow(rowMeta('Belum ada perangkat terdaftar', 'Buat QR pairing untuk menambahkan HP atau browser lain.')),
      );
    }

    const rows: HTMLElement[] = devices.map((device) => {
      const actions = el('div', 'settings-remote-actions');
      actions.append(deviceChip(device), ...deviceActions(device, {
        confirming: confirmRevokeId === device.id,
        setConfirming(confirming) {
          confirmRevokeId = confirming ? device.id : null;
          render();
        },
        async onUnlock() {
          await handlers.onUnlockDevice(device.id);
          setNotice(`Kunci "${device.name}" dibuka.`);
        },
        async onDisconnect() {
          await handlers.onDisconnectDevice(device.id);
          setNotice(`"${device.name}" diputuskan. Pekerjaan agen tetap berjalan.`);
        },
        async onRevoke() {
          confirmRevokeId = null;
          await handlers.onRevokeDevice(device.id);
          setNotice(`Akses "${device.name}" dicabut.`);
        },
        async onRemove() {
          await handlers.onRemoveDevice(device.id);
          setNotice(`"${device.name}" dihapus dari daftar.`);
        },
      }));
      const detail = device.locked ? '3 kali salah PIN' : `Terakhir aktif: ${formatClock(device.lastSeenAt)}`;
      return settingsRow(rowMeta(device.name, detail), actions);
    });

    if (devices.some(d => d.connected && !d.revoked)) {
      rows.push(settingsRow(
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

    return settingsSection('Perangkat terdaftar', 'Putuskan meminta PIN ulang. Cabut mewajibkan pairing QR baru, lalu perangkat bisa dihapus dari daftar.', ...rows);
  }

  function buildPeerAccessSection(onConnectPeer: () => void): HTMLElement {
    return settingsSection(
      'Akses Mac lain dari sini',
      'Opsional. Hanya untuk membuka StasiunAI yang berjalan di Mac kedua.',
      settingsRow(
        rowMeta('Hubungkan ke Mac lain', 'Tidak diperlukan agar HP bisa mengakses Mac ini.'),
        createUiButton({ label: 'Hubungkan…', size: 'sm', onClick: () => onConnectPeer() }),
      ),
    );
  }

  /** Host data that can change from outside this page, such as a phone asking to pair. */
  function liveKey(): string {
    return JSON.stringify([handlers.getPendingPairing?.() ?? null, handlers.listDevices(), handlers.hasPin()]);
  }

  /** Redraw after a host event, keeping whatever the user is typing. */
  function refresh(): void {
    if (liveKey() === renderedLiveKey) return;
    const inputs = () => Array.from(root.querySelectorAll('input')) as HTMLInputElement[];
    const drafts = inputs().map(input => ({ id: input.id, value: input.value, focused: document.activeElement === input }));
    render();
    for (const input of inputs()) {
      const draft = drafts.find(item => item.id === input.id);
      if (!draft) continue;
      input.value = draft.value;
      if (draft.focused) input.focus();
    }
  }

  function render(): void {
    renderedLiveKey = liveKey();
    const state = handlers.getState();
    const parts: HTMLElement[] = [];
    if (noticeText) {
      const notice = el('p', `settings-remote-notice ${noticeTone === 'error' ? 'is-error' : ''}`.trim(), noticeText);
      notice.setAttribute('role', noticeTone === 'error' ? 'alert' : 'status');
      parts.push(notice);
    }
    parts.push(buildAccessSection(state), buildTailscaleSection(state), buildPairingSection(), buildDevicesSection());
    if (handlers.onConnectPeer) parts.push(buildPeerAccessSection(handlers.onConnectPeer));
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
    tailscaleChecked = true;
    render();
  }

  async function show(): Promise<void> {
    render();
    await refreshTailscale();
  }

  return { el: root, show, refresh };
}
