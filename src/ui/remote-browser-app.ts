// Standalone mobile/browser Remote client booted automatically when served by the Tauri Rust gateway.
// Enforces: QR #pair= hash stripping, localStorage deviceToken (PIN-only refresh), sessionStorage sessionToken,
// persistent 3-strike lock handling, DEVICE_REVOKED cleanup, and live WS sync with missed-event replay.
import {
  consumePairingHashFromLocation,
  createRemoteClient,
  parsePairingInput,
  type ParsedPairingInput,
} from '../core/remote/client.js';
import type { RemoteConversationSnapshot } from '../core/remote/conversation-snapshot.js';
import type { HostWorkspaceSnapshot } from '../core/remote/host-manager.js';
import { PIN_LENGTH } from '../core/remote/types.js';
import { createIcon } from './icons.js';
import { createUiButton, createUiInput } from './primitives.js';
import { createCommandId, createRemoteBrowserStorage } from './remote-browser-storage.js';
import { createRemoteDrawer, makeEl, renderConversationMessages } from './remote-browser-view.js';

type Screen = 'pair' | 'pin' | 'locked' | 'workspace';

export interface RemoteBrowserMountOptions {
  hostInfo?: { hostId?: string; hostName?: string };
}

function defaultDeviceName(): string {
  const ua = typeof navigator !== 'undefined' ? navigator.userAgent : '';
  if (/iPhone/i.test(ua)) return 'iPhone';
  if (/iPad/i.test(ua)) return 'iPad';
  if (/Android/i.test(ua)) return 'HP Android';
  return 'Browser Remote';
}

export function mountRemoteBrowserApp(root: HTMLElement, options: RemoteBrowserMountOptions = {}): void {
  const origin = window.location.origin;
  const storage = createRemoteBrowserStorage(origin);
  let storedDevice = storage.loadDevice();
  let sessionToken = storage.loadSession();
  let pendingQr: ParsedPairingInput | null = consumePairingHashFromLocation();
  let hostName = storedDevice?.hostName ?? options.hostInfo?.hostName ?? 'Mac Remote';
  let screen: Screen = !storedDevice ? 'pair' : (sessionToken ? 'workspace' : 'pin');
  let notice = '';
  let noticeTone: 'info' | 'error' = 'info';
  let pinRemaining: number | undefined;
  let pairingWaiting = false;
  let pairingPollTimer: ReturnType<typeof setTimeout> | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let reconnectAttempt = 0;
  let disposed = false;

  let wsStatus: 'connected' | 'reconnecting' | 'disconnected' = 'disconnected';
  let workspace: HostWorkspaceSnapshot | null = null;
  let activeConversationId: string | null = null;
  let activeSnapshot: RemoteConversationSnapshot | null = null;
  const workBlockOpen = new Map<string, boolean>();
  const pendingApprovals = new Set<string>();
  let sending = false;

  const client = createRemoteClient({
    hostUrl: origin,
    ...(storedDevice ? { deviceId: storedDevice.deviceId, deviceToken: storedDevice.deviceToken } : {}),
    ...(sessionToken ? { sessionToken } : {}),
    onCredentialsChanged: (creds) => {
      if (creds.deviceId && creds.deviceToken) {
        storedDevice = {
          deviceId: creds.deviceId,
          deviceToken: creds.deviceToken,
          ...(creds.hostId ? { hostId: creds.hostId } : storedDevice?.hostId ? { hostId: storedDevice.hostId } : {}),
          ...(creds.hostName ? { hostName: creds.hostName } : storedDevice?.hostName ? { hostName: storedDevice.hostName } : {}),
        };
        if (storedDevice.hostName) hostName = storedDevice.hostName;
        storage.saveDevice(storedDevice);
      }
      if (creds.sessionToken) {
        sessionToken = creds.sessionToken;
        storage.saveSession(creds.sessionToken);
      } else {
        sessionToken = null;
        storage.clearSession();
      }
    },
  });

  const shell = makeEl('div', 'rb-app');
  root.replaceChildren(shell);

  function stopPairingPoll(): void {
    if (pairingPollTimer) clearTimeout(pairingPollTimer);
    pairingPollTimer = null;
    pairingWaiting = false;
  }

  function stopReconnect(): void {
    if (reconnectTimer) clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }

  function setNotice(text: string, tone: 'info' | 'error' = 'info'): void {
    notice = text;
    noticeTone = tone;
    render();
  }

  function applyAuthFailure(code?: string, status?: number, fallbackMessage?: string): void {
    stopReconnect();
    client.disconnectWebSocket();
    wsStatus = 'disconnected';
    const outcome = storage.handleAuthFailure(code, status);
    sessionToken = null;
    if (outcome === 'revoked') {
      storedDevice = null;
      workspace = null;
      activeSnapshot = null;
      screen = 'pair';
      notice = fallbackMessage || 'Akses perangkat ini telah dicabut dari Mac. Lakukan pairing ulang lewat QR baru.';
      noticeTone = 'error';
    } else if (outcome === 'locked') {
      screen = 'locked';
      notice = fallbackMessage || 'Perangkat dikunci karena 3 kali salah PIN. Buka kunci dari Mac host.';
      noticeTone = 'error';
    } else {
      screen = storedDevice ? 'pin' : 'pair';
      notice = fallbackMessage || 'Masukkan PIN 6 digit untuk melanjutkan.';
      noticeTone = 'info';
    }
    render();
  }

  async function refreshConversation(convId: string): Promise<void> {
    const res = await client.fetchConversation<RemoteConversationSnapshot>(convId);
    if (!res.ok) {
      if (res.status === 401 || res.status === 403 || res.status === 423) {
        applyAuthFailure(res.code, res.status, res.message);
      }
      return;
    }
    if (res.data?.conversation && convId === activeConversationId) {
      activeSnapshot = res.data.conversation;
      renderWorkspaceBody();
    }
  }

  async function refreshWorkspace(): Promise<boolean> {
    const res = await client.fetchWorkspace();
    if (!res.ok) {
      if (res.status === 401 || res.status === 403 || res.status === 423) {
        applyAuthFailure(res.code, res.status, res.message);
      } else {
        setNotice(res.message ?? 'Gagal memuat data host.', 'error');
      }
      return false;
    }
    if (res.data?.host?.name) hostName = res.data.host.name;
    workspace = res.data?.workspace ?? null;
    const convs = workspace?.conversations ?? [];
    if (!activeConversationId || !convs.some(c => c.id === activeConversationId)) {
      activeConversationId = convs[0]?.id ?? null;
    }
    render();
    if (activeConversationId) {
      await refreshConversation(activeConversationId);
    }
    return true;
  }

  async function replayActiveEvents(): Promise<void> {
    if (!activeSnapshot) return;
    const lastAssistant = [...activeSnapshot.messages].reverse().find(m => m.role === 'assistant');
    if (!lastAssistant) return;
    const turnId = `${activeSnapshot.id}:${lastAssistant.id}`;
    await client.fetchEventsSince(turnId).catch(() => {});
  }

  function scheduleReconnect(): void {
    if (disposed || screen !== 'workspace' || !sessionToken) return;
    stopReconnect();
    wsStatus = 'reconnecting';
    updateHeaderStatus();
    const delay = Math.min(10_000, 1_000 * Math.pow(1.6, reconnectAttempt));
    reconnectAttempt += 1;
    reconnectTimer = setTimeout(() => {
      void connectStream();
    }, delay);
  }

  async function connectStream(): Promise<void> {
    if (disposed || screen !== 'workspace' || !sessionToken) return;
    const result = await client.connectBrowserWebSocket({
      onOpen: () => {
        reconnectAttempt = 0;
        wsStatus = 'connected';
        updateHeaderStatus();
      },
      onEvent: (raw) => {
        if (!raw || typeof raw !== 'object') return;
        const ev = raw as Record<string, unknown>;
        if (ev.type === 'ready') {
          wsStatus = 'connected';
          updateHeaderStatus();
          void replayActiveEvents();
          if (activeConversationId) void refreshConversation(activeConversationId);
          return;
        }
        if (ev.type === 'conversation_updated') {
          const convId = typeof ev.conversationId === 'string' ? ev.conversationId : '';
          if (convId && convId === activeConversationId) {
            void refreshConversation(convId);
          } else if (convId) {
            void refreshWorkspace();
          }
          return;
        }
        if (ev.type === 'command_ack') {
          const ok = ev.ok === true;
          const msg = typeof ev.message === 'string' ? ev.message : '';
          if (msg) setToastLine(msg, ok ? 'info' : 'error');
          if (activeConversationId) void refreshConversation(activeConversationId);
          return;
        }
        if (activeConversationId && ev.conversationId === activeConversationId) {
          void refreshConversation(activeConversationId);
        }
      },
      onClose: (code) => {
        if (code === 4001) {
          // Host revoked, disconnected, locked, or disabled Remote; verify by hitting /remote/workspace.
          void refreshWorkspace();
          return;
        }
        wsStatus = 'disconnected';
        updateHeaderStatus();
        scheduleReconnect();
      },
      onError: () => {
        wsStatus = 'reconnecting';
        updateHeaderStatus();
      },
    });

    if (!result.ok) {
      if (result.status === 401 || result.status === 403 || result.status === 423) {
        applyAuthFailure(result.code, result.status, result.message);
      } else {
        scheduleReconnect();
      }
    }
  }

  async function submitApproval(approvalId: string, allow: boolean): Promise<void> {
    if (!activeConversationId || pendingApprovals.has(approvalId)) return;
    pendingApprovals.add(approvalId);
    renderWorkspaceBody();
    const res = await client.sendCommand({
      id: createCommandId(),
      type: allow ? 'approve' : 'deny',
      payload: { conversationId: activeConversationId, approvalId },
    });
    pendingApprovals.delete(approvalId);
    if (!res.ok) {
      if (res.status === 401 || res.status === 403 || res.status === 423) {
        applyAuthFailure(res.code, res.status, res.message);
        return;
      }
      setToastLine(res.message ?? 'Gagal mengirim keputusan.', 'error');
    } else {
      setToastLine(allow ? 'Persetujuan dikirim…' : 'Penolakan dikirim…', 'info');
    }
    renderWorkspaceBody();
  }

  const drawer = createRemoteDrawer({
    onSelectConversation: (id) => {
      activeConversationId = id;
      activeSnapshot = null;
      render();
      void refreshConversation(id);
    },
    onRefresh: () => {
      void refreshWorkspace();
    },
    onDisconnect: () => {
      void (async () => {
        stopReconnect();
        await client.logout().catch(() => {});
        sessionToken = null;
        storage.clearSession();
        screen = 'pin';
        notice = 'Koneksi diputuskan. Masukkan PIN 6 digit untuk masuk kembali.';
        noticeTone = 'info';
        render();
      })();
    },
  });

  // Live workspace DOM nodes retained so streaming updates don't reset composer input focus.
  let wsStatusChip: HTMLElement | null = null;
  let wsTitleEl: HTMLElement | null = null;
  let wsMessagesEl: HTMLElement | null = null;
  let wsToastEl: HTMLElement | null = null;
  let wsStopBtn: HTMLButtonElement | null = null;
  let wsSendBtn: HTMLButtonElement | null = null;
  let wsTextarea: HTMLTextAreaElement | null = null;

  function setToastLine(text: string, tone: 'info' | 'error' = 'info'): void {
    if (!wsToastEl) return;
    wsToastEl.textContent = text;
    wsToastEl.className = `rb-inline-toast is-${tone}`;
    wsToastEl.hidden = !text;
  }

  function updateHeaderStatus(): void {
    if (!wsStatusChip) return;
    wsStatusChip.textContent = wsStatus === 'connected' ? 'Terhubung' : wsStatus === 'reconnecting' ? 'Menyambung…' : 'Terputus';
    wsStatusChip.className = `remote-status-chip is-${wsStatus === 'connected' ? 'ok' : wsStatus === 'reconnecting' ? 'warn' : 'muted'}`;
    drawer.render({ hostName, workspace, activeConversationId, wsStatus });
  }

  function renderWorkspaceBody(): void {
    if (!wsMessagesEl) return;
    const convTitle = activeSnapshot?.title
      ?? workspace?.conversations.find(c => c.id === activeConversationId)?.title
      ?? hostName;
    if (wsTitleEl) wsTitleEl.textContent = convTitle;
    const nearBottom = wsMessagesEl.scrollHeight - wsMessagesEl.scrollTop - wsMessagesEl.clientHeight < 120;
    renderConversationMessages(wsMessagesEl, activeSnapshot, {
      workBlockOpen,
      pendingApprovals,
      onApprovalDecision: (approvalId, allow) => {
        void submitApproval(approvalId, allow);
      },
    });
    if (wsStopBtn) wsStopBtn.hidden = !activeSnapshot?.running;
    if (nearBottom) wsMessagesEl.scrollTop = wsMessagesEl.scrollHeight;
    drawer.render({ hostName, workspace, activeConversationId, wsStatus });
  }

  async function sendComposerMessage(): Promise<void> {
    if (!wsTextarea || !activeConversationId || sending) return;
    const text = wsTextarea.value.trim();
    if (!text) return;
    sending = true;
    if (wsSendBtn) wsSendBtn.disabled = true;
    const res = await client.sendCommand({
      id: createCommandId(),
      type: 'send_message',
      payload: { conversationId: activeConversationId, text },
    });
    sending = false;
    if (wsSendBtn) wsSendBtn.disabled = false;
    if (!res.ok) {
      if (res.status === 401 || res.status === 403 || res.status === 423) {
        applyAuthFailure(res.code, res.status, res.message);
        return;
      }
      setToastLine(res.message ?? 'Gagal mengirim pesan.', 'error');
      return;
    }
    wsTextarea.value = '';
    setToastLine('Pesan dikirim ke Mac host.', 'info');
  }

  async function stopRunningTurn(): Promise<void> {
    if (!activeConversationId) return;
    const res = await client.sendCommand({
      id: createCommandId(),
      type: 'stop_turn',
      payload: { conversationId: activeConversationId },
    });
    if (!res.ok) {
      if (res.status === 401 || res.status === 403 || res.status === 423) {
        applyAuthFailure(res.code, res.status, res.message);
        return;
      }
      setToastLine(res.message ?? 'Gagal menghentikan giliran.', 'error');
      return;
    }
    setToastLine('Permintaan berhenti dikirim.', 'info');
  }

  function pollPairingClaim(qr: ParsedPairingInput): void {
    stopPairingPoll();
    pairingWaiting = true;
    const tick = async () => {
      if (disposed || !pairingWaiting) return;
      const claim = await client.claimPairing(qr.challengeId, qr.token);
      if (claim.ok && claim.data?.deviceId && claim.data?.deviceToken) {
        stopPairingPoll();
        screen = 'pin';
        pendingQr = null;
        setNotice('Pairing disetujui! Masukkan PIN 6 digit host untuk mulai memantau.');
        return;
      }
      if (claim.pending) {
        pairingPollTimer = setTimeout(() => { void tick(); }, 1_500);
        return;
      }
      stopPairingPoll();
      setNotice(claim.message ?? 'Permintaan pairing ditolak atau kedaluwarsa.', 'error');
    };
    void tick();
  }

  async function startPairing(qr: ParsedPairingInput, deviceName: string): Promise<void> {
    const req = await client.requestPairing(qr, deviceName);
    if (!req.ok) {
      setNotice(req.message ?? 'Gagal mengirim permintaan pairing.', 'error');
      return;
    }
    pendingQr = qr;
    setNotice('Menunggu persetujuan di aplikasi StasiunAI pada Mac host…');
    pollPairingClaim(qr);
  }

  function renderNotice(): HTMLElement | null {
    if (!notice) return null;
    const p = makeEl('p', `rb-notice ${noticeTone === 'error' ? 'is-error' : ''}`.trim(), notice);
    p.setAttribute('role', noticeTone === 'error' ? 'alert' : 'status');
    return p;
  }

  function renderPairScreen(): void {
    const card = makeEl('main', 'rb-auth-card');
    const brand = makeEl('div', 'rb-brand');
    brand.append(createIcon('monitor', { size: 22 }), makeEl('h1', 'rb-title', 'StasiunAI Remote'));
    card.append(brand, makeEl('p', 'rb-subtitle', `Hubungkan perangkat ini ke ${hostName}. URL saja tidak membuka data tanpa persetujuan Mac dan PIN.`));

    const n = renderNotice();
    if (n) card.append(n);

    const nameInput = createUiInput({ id: 'rb-device-name', value: defaultDeviceName(), placeholder: 'Nama perangkat (mis. iPhone)' });
    const nameField = makeEl('label', 'rb-field');
    nameField.append(makeEl('span', 'form-label', 'Nama perangkat ini'), nameInput.el);
    card.append(nameField);

    if (pendingQr) {
      const pairBtn = createUiButton({
        label: pairingWaiting ? 'Menunggu persetujuan di Mac…' : 'Minta pairing ke Mac',
        variant: 'primary',
        onClick: () => { void startPairing(pendingQr!, nameInput.value); },
      });
      pairBtn.disabled = pairingWaiting;
      card.append(pairBtn);
    } else {
      const pasteInput = makeEl('textarea', 'rb-textarea rb-pair-input');
      pasteInput.placeholder = 'Tempel link pairing (#pair=...) atau JSON QR dari Pengaturan → Remote di Mac';
      pasteInput.rows = 3;
      const pasteField = makeEl('label', 'rb-field');
      pasteField.append(makeEl('span', 'form-label', 'Link atau JSON QR pairing'), pasteInput);
      const pairBtn = createUiButton({
        label: 'Pasangkan perangkat',
        variant: 'primary',
        onClick: () => {
          try {
            const parsed = parsePairingInput(pasteInput.value, origin);
            void startPairing(parsed, nameInput.value);
          } catch (error) {
            setNotice(error instanceof Error ? error.message : 'Format pairing tidak valid.', 'error');
          }
        },
      });
      card.append(pasteField, pairBtn);
    }

    shell.replaceChildren(card);
  }

  function renderPinScreen(): void {
    const card = makeEl('main', 'rb-auth-card');
    const brand = makeEl('div', 'rb-brand');
    brand.append(createIcon('lock', { size: 20 }), makeEl('h1', 'rb-title', hostName));
    const desc = pinRemaining !== undefined
      ? `Masukkan PIN ${PIN_LENGTH} digit host. Sisa percobaan: ${pinRemaining}.`
      : `Perangkat ini sudah terdaftar. Masukkan PIN ${PIN_LENGTH} digit host untuk membuka sesi.`;
    card.append(brand, makeEl('p', 'rb-subtitle', desc));

    const n = renderNotice();
    if (n) card.append(n);

    const form = makeEl('form', 'rb-form');
    const pinInput = createUiInput({ id: 'rb-pin-input', type: 'password', placeholder: `${PIN_LENGTH} digit angka`, ariaLabel: 'PIN 6 digit host' });
    pinInput.input.inputMode = 'numeric';
    pinInput.input.maxLength = PIN_LENGTH;
    pinInput.input.autocomplete = 'one-time-code';

    const submitBtn = createUiButton({ label: 'Masuk', variant: 'primary' });
    submitBtn.type = 'submit';
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      const pin = pinInput.value.trim();
      if (!/^\d{6}$/.test(pin)) {
        setNotice(`PIN harus tepat ${PIN_LENGTH} digit angka.`, 'error');
        return;
      }
      submitBtn.disabled = true;
      void (async () => {
        const res = await client.authenticateWithPin(pin);
        submitBtn.disabled = false;
        if (res.ok && res.data?.sessionToken) {
          pinRemaining = undefined;
          notice = '';
          screen = 'workspace';
          render();
          const ok = await refreshWorkspace();
          if (ok) void connectStream();
          return;
        }
        pinInput.value = '';
        if (res.status === 423 || res.code === 'DEVICE_LOCKED' || res.code === 'DEVICE_REVOKED') {
          applyAuthFailure(res.code, res.status, res.message);
          return;
        }
        pinRemaining = res.remainingAttempts;
        setNotice(res.message ?? 'PIN salah.', 'error');
      })();
    });

    form.append(pinInput.el, submitBtn);
    const forgetBtn = createUiButton({
      label: 'Hapus pairing perangkat ini',
      variant: 'ghost',
      size: 'sm',
      onClick: () => {
        storage.clearDevice();
        storedDevice = null;
        sessionToken = null;
        pinRemaining = undefined;
        screen = 'pair';
        setNotice('Data pairing dihapus dari browser ini.');
      },
    });
    card.append(form, forgetBtn);
    shell.replaceChildren(card);
    setTimeout(() => pinInput.input.focus(), 30);
  }

  function renderLockedScreen(): void {
    const card = makeEl('main', 'rb-auth-card');
    const brand = makeEl('div', 'rb-brand');
    brand.append(createIcon('shield', { size: 22 }), makeEl('h1', 'rb-title', 'Perangkat terkunci'));
    card.append(
      brand,
      makeEl('p', 'rb-subtitle', notice || 'PIN salah 3 kali berturut-turut. Buka kunci perangkat ini dari Pengaturan → Remote di Mac host.'),
      createUiButton({
        label: 'Coba lagi setelah dibuka',
        variant: 'primary',
        onClick: () => {
          screen = 'pin';
          pinRemaining = undefined;
          setNotice('Masukkan PIN host setelah kunci dibuka dari Mac.');
        },
      }),
    );
    shell.replaceChildren(card);
  }

  function renderWorkspaceScreen(): void {
    const header = makeEl('header', 'rb-topbar');
    const menuBtn = createUiButton({
      label: '',
      icon: 'panel-left',
      size: 'sm',
      variant: 'ghost',
      ariaLabel: 'Buka daftar percakapan',
      onClick: () => drawer.open(),
    });
    const titleBox = makeEl('div', 'rb-topbar-title');
    wsTitleEl = makeEl('span', 'rb-topbar-name', activeSnapshot?.title ?? hostName);
    wsStatusChip = makeEl('span', 'remote-status-chip is-muted', 'Menghubungkan…');
    titleBox.append(wsTitleEl, wsStatusChip);
    const refreshBtn = createUiButton({
      label: '',
      icon: 'refresh',
      size: 'sm',
      variant: 'ghost',
      ariaLabel: 'Segarkan percakapan',
      onClick: () => { void refreshWorkspace(); },
    });
    header.append(menuBtn, titleBox, refreshBtn);

    wsToastEl = makeEl('div', 'rb-inline-toast');
    wsToastEl.hidden = true;
    wsToastEl.setAttribute('role', 'status');

    wsMessagesEl = makeEl('main', 'rb-messages');

    const composer = makeEl('form', 'rb-composer');
    wsTextarea = makeEl('textarea', 'rb-textarea');
    wsTextarea.rows = 1;
    wsTextarea.placeholder = 'Kirim instruksi ke agen di Mac…';
    wsTextarea.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' && !event.shiftKey && window.matchMedia?.('(min-width: 768px)').matches) {
        event.preventDefault();
        void sendComposerMessage();
      }
    });

    wsStopBtn = createUiButton({
      label: 'Stop',
      icon: 'square',
      size: 'sm',
      variant: 'danger',
      onClick: () => { void stopRunningTurn(); },
    });
    wsStopBtn.hidden = !activeSnapshot?.running;

    wsSendBtn = createUiButton({
      label: '',
      icon: 'arrow-up',
      size: 'sm',
      variant: 'primary',
      ariaLabel: 'Kirim pesan',
    });
    wsSendBtn.type = 'submit';
    composer.addEventListener('submit', (event) => {
      event.preventDefault();
      void sendComposerMessage();
    });
    composer.append(wsTextarea, wsStopBtn, wsSendBtn);

    shell.replaceChildren(header, wsToastEl, wsMessagesEl, composer, drawer.el);
    updateHeaderStatus();
    renderWorkspaceBody();
  }

  function render(): void {
    if (screen === 'pair') renderPairScreen();
    else if (screen === 'pin') renderPinScreen();
    else if (screen === 'locked') renderLockedScreen();
    else renderWorkspaceScreen();
  }

  window.addEventListener('beforeunload', () => {
    disposed = true;
    stopPairingPoll();
    stopReconnect();
    client.disconnectWebSocket();
  });

  render();
  if (screen === 'pair' && pendingQr) {
    void startPairing(pendingQr, defaultDeviceName());
  } else if (screen === 'workspace') {
    void refreshWorkspace().then((ok) => {
      if (ok) void connectStream();
    });
  }
}
