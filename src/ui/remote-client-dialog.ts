// Peer Mac / Remote client pairing, camera QR scan, 6-digit PIN re-auth, and saved-peer dialog.
// Reuses StasiunAI dialog lifecycle, inputs, buttons, and icons.
import {
  createRemoteClient,
  normalizeRemoteHostUrl,
  parsePairingQrPayload,
  type ParsedPairingQr,
  type RemoteClientCredentials,
  type RemoteFetchFn,
} from '../core/remote/client.js';
import { isValidPin } from '../core/remote/crypto.js';
import { PIN_LENGTH, type RemoteHostProfile } from '../core/remote/types.js';
import { manageDialog } from './dialog-lifecycle.js';
import { createIcon } from './icons.js';
import { createUiButton, createUiInput } from './primitives.js';
import { setButtonBusy } from './spinner.js';

export interface RemoteClientDialogHandlers {
  onHostPaired: (host: RemoteHostProfile, creds: { deviceId: string; deviceToken: string; sessionToken?: string }) => Promise<void> | void;
  onPinAuthenticated?: (host: RemoteHostProfile, sessionToken: string) => Promise<void> | void;
  onHostUpdated?: (hostId: string, patch: { name: string; url: string }) => Promise<void> | void;
  onHostRemoved?: (hostId: string) => Promise<void> | void;
  fetchImpl?: RemoteFetchFn;
}

interface BarcodeResult {
  rawValue?: string;
}

interface BarcodeDetectorLike {
  detect: (source: ImageBitmapSource) => Promise<BarcodeResult[]>;
}

type BarcodeDetectorCtor = new (opts?: { formats?: string[] }) => BarcodeDetectorLike;

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className = '', text = ''): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

function getBarcodeDetectorCtor(): BarcodeDetectorCtor | null {
  const ctor = (globalThis as { BarcodeDetector?: BarcodeDetectorCtor }).BarcodeDetector;
  return typeof ctor === 'function' ? ctor : null;
}

export function createRemoteClientDialog(mountPoint: HTMLElement, handlers: RemoteClientDialogHandlers) {
  const dialog = document.createElement('dialog');
  dialog.className = 'stasiun-dialog stasiun-form-dialog';

  const header = el('div', 'dialog-header');
  const title = el('h2', 'dialog-title', 'Hubungkan ke Mac lain');
  const closeBtn = createUiButton({
    variant: 'custom',
    className: 'dialog-close-btn',
    ariaLabel: 'Tutup dialog pairing',
    onClick: () => close(),
  });
  closeBtn.appendChild(createIcon('x', { size: 16 }));
  header.append(title, closeBtn);

  const body = el('div', 'dialog-body');
  const intro = el('p', 'settings-row-desc', 'URL saja tidak membuka akses. Pairing sekali pakai harus disetujui dari Mac tujuan lalu dikonfirmasi dengan PIN 6 digit.');
  const statusEl = el('p', 'remote-feedback', '');
  statusEl.hidden = true;
  statusEl.setAttribute('role', 'status');

  // --- Pairing section ---
  const pairWrap = el('div', 'remote-dialog-section');
  const deviceField = el('div', 'form-field');
  deviceField.append(el('label', 'form-label', 'Nama perangkat ini'));
  const deviceInput = createUiInput({ placeholder: 'Contoh: MacBook Kerja', clearable: true });
  deviceInput.value = 'StasiunAI Remote';
  deviceField.append(deviceInput.el);

  const qrField = el('div', 'form-field');
  qrField.append(el('label', 'form-label', 'Payload QR pairing'));
  const qrInput = createUiInput({ placeholder: 'Tempel JSON QR dari Pengaturan → Remote di Mac tujuan', clearable: true });
  const scanRow = el('div', 'remote-dialog-inline');
  const scanBtn = createUiButton({ label: 'Pindai QR kamera', size: 'sm', variant: 'secondary', icon: 'monitor' });
  const stopScanBtn = createUiButton({ label: 'Hentikan kamera', size: 'sm', variant: 'ghost' });
  stopScanBtn.hidden = true;
  scanRow.append(scanBtn, stopScanBtn);
  const videoEl = document.createElement('video');
  videoEl.className = 'remote-qr-video';
  videoEl.playsInline = true;
  videoEl.muted = true;
  videoEl.hidden = true;
  qrField.append(qrInput.el, scanRow, videoEl);

  const pairActions = el('div', 'dialog-footer');
  const pairBtn = createUiButton({ label: 'Minta pairing', variant: 'primary', className: 'btn-primary' });
  const claimBtn = createUiButton({ label: 'Cek persetujuan', variant: 'secondary', className: 'btn-secondary' });
  claimBtn.hidden = true;
  pairActions.append(claimBtn, pairBtn);
  pairWrap.append(deviceField, qrField, pairActions);

  // --- PIN section (shared between new pairing and re-auth) ---
  const pinSection = el('div', 'form-field');
  pinSection.hidden = true;
  const pinLabel = el('label', 'form-label', `Masukkan PIN ${PIN_LENGTH} digit host`);
  const pinInput = createUiInput({
    type: 'password',
    placeholder: `${PIN_LENGTH} digit`,
    autocomplete: 'one-time-code',
  });
  pinInput.input.maxLength = PIN_LENGTH;
  pinInput.input.inputMode = 'numeric';
  const pinBtn = createUiButton({ label: 'Masuk dengan PIN', variant: 'primary', className: 'btn-primary' });
  pinSection.append(pinLabel, pinInput.el, pinBtn);

  // --- Manage saved peer section ---
  const manageWrap = el('div', 'remote-dialog-section');
  manageWrap.hidden = true;
  const manageNameField = el('div', 'form-field');
  manageNameField.append(el('label', 'form-label', 'Nama komputer'));
  const manageNameInput = createUiInput({ placeholder: 'Nama tampilan komputer', clearable: true });
  manageNameField.append(manageNameInput.el);

  const manageUrlField = el('div', 'form-field');
  manageUrlField.append(el('label', 'form-label', 'URL host (HTTPS)'));
  const manageUrlInput = createUiInput({ placeholder: 'https://mac-kerja.tailnet.ts.net', clearable: true });
  manageUrlField.append(manageUrlInput.el);

  const manageActions = el('div', 'dialog-footer');
  const removeBtn = createUiButton({ label: 'Hapus komputer', variant: 'danger' });
  const cancelRemoveBtn = createUiButton({ label: 'Batal', variant: 'ghost' });
  cancelRemoveBtn.hidden = true;
  const confirmRemoveBtn = createUiButton({ label: 'Ya, hapus', variant: 'danger' });
  confirmRemoveBtn.hidden = true;
  const saveManageBtn = createUiButton({ label: 'Simpan perubahan', variant: 'primary', className: 'btn-primary' });
  manageActions.append(removeBtn, cancelRemoveBtn, confirmRemoveBtn, saveManageBtn);
  manageWrap.append(manageNameField, manageUrlField, manageActions);

  body.append(intro, pairWrap, pinSection, manageWrap, statusEl);
  dialog.append(header, body);
  mountPoint.appendChild(dialog);

  const lifecycle = manageDialog(dialog, title, pairBtn, 'stasiun-remote-pair-title');

  let mode: 'pair' | 'pin' | 'manage' = 'pair';
  let activeQr: ParsedPairingQr | null = null;
  let activeHost: RemoteHostProfile | null = null;
  let activeClient: ReturnType<typeof createRemoteClient> | null = null;
  let pairedDeviceId: string | null = null;
  let pairedDeviceToken: string | null = null;
  let scanStream: MediaStream | null = null;
  let scanTimer: number | null = null;

  function showStatus(text: string, tone: 'ok' | 'warn' | 'danger'): void {
    statusEl.hidden = false;
    statusEl.textContent = text;
    statusEl.className = `remote-feedback is-${tone}`;
  }

  function stopCamera(): void {
    if (scanTimer !== null) {
      window.clearInterval(scanTimer);
      scanTimer = null;
    }
    if (scanStream) {
      for (const track of scanStream.getTracks()) track.stop();
      scanStream = null;
    }
    videoEl.srcObject = null;
    videoEl.hidden = true;
    stopScanBtn.hidden = true;
    scanBtn.hidden = false;
  }

  function close(): void {
    stopCamera();
    lifecycle.close();
  }

  dialog.addEventListener('close', () => stopCamera());

  function reset(): void {
    stopCamera();
    activeQr = null;
    activeHost = null;
    activeClient = null;
    pairedDeviceId = null;
    pairedDeviceToken = null;
    pairWrap.hidden = true;
    pinSection.hidden = true;
    manageWrap.hidden = true;
    claimBtn.hidden = true;
    pairBtn.hidden = false;
    removeBtn.hidden = false;
    cancelRemoveBtn.hidden = true;
    confirmRemoveBtn.hidden = true;
    pinInput.value = '';
    statusEl.hidden = true;
    statusEl.textContent = '';
  }

  stopScanBtn.addEventListener('click', () => stopCamera());

  scanBtn.addEventListener('click', async () => {
    const Detector = getBarcodeDetectorCtor();
    if (!Detector || !navigator.mediaDevices?.getUserMedia) {
      showStatus('Pemindai QR kamera tidak tersedia di perangkat ini. Silakan tempel JSON QR secara manual.', 'warn');
      return;
    }
    try {
      stopCamera();
      scanStream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' }, audio: false });
      videoEl.srcObject = scanStream;
      videoEl.hidden = false;
      stopScanBtn.hidden = false;
      scanBtn.hidden = true;
      await videoEl.play();
      const detector = new Detector({ formats: ['qr_code'] });
      showStatus('Arahkan kamera ke QR pairing di Mac tujuan…', 'warn');
      scanTimer = window.setInterval(async () => {
        if (videoEl.hidden || videoEl.readyState < 2) return;
        try {
          const codes = await detector.detect(videoEl);
          const raw = codes.find(c => typeof c.rawValue === 'string' && c.rawValue.trim())?.rawValue;
          if (!raw) return;
          qrInput.value = raw.trim();
          stopCamera();
          showStatus('QR terbaca. Tekan Minta pairing untuk melanjutkan.', 'ok');
        } catch {
          // Keep scanning until a valid QR is detected or user cancels.
        }
      }, 350);
    } catch {
      stopCamera();
      showStatus('Akses kamera ditolak atau gagal dibuka. Silakan tempel JSON QR secara manual.', 'warn');
    }
  });

  pairBtn.addEventListener('click', async () => {
    setButtonBusy(pairBtn, true, 'Mengirim…');
    try {
      const qr = parsePairingQrPayload(qrInput.value);
      const client = createRemoteClient({
        hostUrl: qr.hostUrl,
        ...(handlers.fetchImpl ? { fetchImpl: handlers.fetchImpl } : {}),
      });
      const res = await client.requestPairing(qr, deviceInput.value);
      if (!res.ok) {
        showStatus(res.message ?? 'Gagal meminta pairing.', 'danger');
        return;
      }
      activeQr = qr;
      activeClient = client;
      claimBtn.hidden = false;
      pairBtn.hidden = true;
      showStatus(`Permintaan dikirim ke ${qr.hostName}. Setujui di Pengaturan → Remote pada Mac tujuan, lalu tekan Cek persetujuan.`, 'warn');
    } catch (error) {
      showStatus(error instanceof Error ? error.message : 'Payload QR tidak valid.', 'danger');
    } finally {
      setButtonBusy(pairBtn, false);
    }
  });

  claimBtn.addEventListener('click', async () => {
    if (!activeQr || !activeClient) return;
    setButtonBusy(claimBtn, true, 'Memeriksa…');
    try {
      const res = await activeClient.claimPairing(activeQr.challengeId, activeQr.token);
      if (res.pending) {
        showStatus('Menunggu persetujuan lokal di Mac tujuan.', 'warn');
        return;
      }
      if (!res.ok || !res.data?.deviceId || !res.data?.deviceToken) {
        showStatus(res.message ?? 'Gagal mengambil token pairing.', 'danger');
        return;
      }
      pairedDeviceId = res.data.deviceId;
      pairedDeviceToken = res.data.deviceToken;
      claimBtn.hidden = true;
      pinSection.hidden = false;
      showStatus(`Pairing disetujui oleh ${activeQr.hostName}. Masukkan PIN ${PIN_LENGTH} digit untuk membuka akses.`, 'ok');
      pinInput.input.focus();
    } catch {
      showStatus('Tidak dapat terhubung ke host tujuan.', 'danger');
    } finally {
      setButtonBusy(claimBtn, false);
    }
  });

  pinBtn.addEventListener('click', async () => {
    if (!activeClient) return;
    const pin = pinInput.value.trim();
    if (!isValidPin(pin)) {
      showStatus(`PIN harus tepat ${PIN_LENGTH} digit angka.`, 'danger');
      return;
    }
    setButtonBusy(pinBtn, true, 'Memverifikasi…');
    try {
      const res = await activeClient.authenticateWithPin(pin);
      pinInput.value = '';
      if (!res.ok || !res.data?.sessionToken) {
        const suffix = typeof res.remainingAttempts === 'number' ? ` Sisa percobaan: ${res.remainingAttempts}.` : '';
        showStatus(`${res.message ?? 'PIN ditolak.'}${suffix}`, res.status === 423 ? 'danger' : 'warn');
        return;
      }
      if (mode === 'pin' && activeHost) {
        await handlers.onPinAuthenticated?.(activeHost, res.data.sessionToken);
        close();
        return;
      }
      if (!activeQr || !pairedDeviceId || !pairedDeviceToken) return;
      await handlers.onHostPaired(
        {
          id: activeQr.hostId,
          name: activeQr.hostName,
          status: 'online',
          url: activeQr.hostUrl,
          lastSeenAt: Date.now(),
        },
        {
          deviceId: pairedDeviceId,
          deviceToken: pairedDeviceToken,
          sessionToken: res.data.sessionToken,
        },
      );
      close();
    } catch {
      showStatus('Gagal memverifikasi PIN ke host tujuan.', 'danger');
    } finally {
      setButtonBusy(pinBtn, false);
    }
  });

  saveManageBtn.addEventListener('click', async () => {
    if (!activeHost) return;
    setButtonBusy(saveManageBtn, true, 'Menyimpan…');
    try {
      const name = manageNameInput.value.trim();
      if (!name) throw new Error('Nama komputer wajib diisi.');
      const url = normalizeRemoteHostUrl(manageUrlInput.value);
      await handlers.onHostUpdated?.(activeHost.id, { name, url });
      close();
    } catch (error) {
      showStatus(error instanceof Error ? error.message : 'Gagal memperbarui komputer.', 'danger');
    } finally {
      setButtonBusy(saveManageBtn, false);
    }
  });

  removeBtn.addEventListener('click', () => {
    removeBtn.hidden = true;
    cancelRemoveBtn.hidden = false;
    confirmRemoveBtn.hidden = false;
  });

  cancelRemoveBtn.addEventListener('click', () => {
    removeBtn.hidden = false;
    cancelRemoveBtn.hidden = true;
    confirmRemoveBtn.hidden = true;
  });

  confirmRemoveBtn.addEventListener('click', async () => {
    if (!activeHost) return;
    setButtonBusy(confirmRemoveBtn, true, 'Menghapus…');
    try {
      await handlers.onHostRemoved?.(activeHost.id);
      close();
    } finally {
      setButtonBusy(confirmRemoveBtn, false);
    }
  });

  return {
    open() {
      mode = 'pair';
      reset();
      title.textContent = 'Hubungkan ke Mac lain';
      intro.textContent = 'URL saja tidak membuka akses. Pairing sekali pakai harus disetujui dari Mac tujuan lalu dikonfirmasi dengan PIN 6 digit.';
      pinLabel.textContent = `Masukkan PIN ${PIN_LENGTH} digit host`;
      pairWrap.hidden = false;
      lifecycle.open(qrInput.input);
    },
    openForPin(host: RemoteHostProfile, creds: RemoteClientCredentials) {
      mode = 'pin';
      reset();
      activeHost = host;
      if (!host.url || !creds.deviceToken) {
        title.textContent = `Pairing ulang ${host.name}`;
        intro.textContent = 'Kredensial perangkat belum ada di sesi ini (tidak disimpan plaintext di disk). Lakukan pairing ulang lewat QR untuk membuka akses.';
        pairWrap.hidden = false;
        lifecycle.open(qrInput.input);
        return;
      }
      activeClient = createRemoteClient({
        hostUrl: host.url,
        ...(creds.deviceId ? { deviceId: creds.deviceId } : {}),
        deviceToken: creds.deviceToken,
        ...(handlers.fetchImpl ? { fetchImpl: handlers.fetchImpl } : {}),
      });
      title.textContent = `Masuk ke ${host.name}`;
      intro.textContent = `Masukkan PIN ${PIN_LENGTH} digit untuk melanjutkan akses ke ${host.name}.`;
      pinLabel.textContent = `PIN ${PIN_LENGTH} digit ${host.name}`;
      pinSection.hidden = false;
      lifecycle.open(pinInput.input);
    },
    openManagePeer(host: RemoteHostProfile) {
      mode = 'manage';
      reset();
      activeHost = host;
      title.textContent = `Kelola ${host.name}`;
      intro.textContent = 'Perbarui nama tampilan atau URL HTTPS host ini. Token perangkat tetap di memori sesi dan tidak ditulis plaintext.';
      manageNameInput.value = host.name;
      manageUrlInput.value = host.url ?? '';
      manageWrap.hidden = false;
      lifecycle.open(manageNameInput.input);
    },
    close,
  };
}
