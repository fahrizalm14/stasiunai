// Isolated workspace panel displayed when the user switches to a paired peer Mac.
// Strictly uses textContent and reusable UI primitives; never mixes local chat state with peer data.
import type { HostWorkspaceSnapshot } from '../core/remote/host-manager.js';
import type { RemoteHostProfile } from '../core/remote/types.js';
import { createIcon } from './icons.js';
import { createUiButton, createUiInput } from './primitives.js';
import { setButtonBusy } from './spinner.js';

export type PeerConnectionState = 'online' | 'offline' | 'connecting' | 'auth_required' | 'locked';

export interface RemotePeerViewState {
  host: RemoteHostProfile;
  connection: PeerConnectionState;
  workspace: HostWorkspaceSnapshot;
  selectedConversationId: string | null;
  statusMessage?: string;
  events: string[];
}

export interface RemotePeerViewHandlers {
  onRefresh: () => Promise<void> | void;
  onSendMessage: (conversationId: string | null, text: string) => Promise<void> | void;
  onStopTurn: (conversationId: string | null) => Promise<void> | void;
  onAuthenticatePin: () => void;
  onDisconnect: () => Promise<void> | void;
  onBackToLocal: () => void;
  onSelectConversation?: (conversationId: string) => void;
}

const CONNECTION_LABELS: Record<PeerConnectionState, { label: string; tone: 'ok' | 'warn' | 'danger' | 'muted' }> = {
  online: { label: 'Online', tone: 'ok' },
  connecting: { label: 'Menghubungkan ulang…', tone: 'warn' },
  offline: { label: 'Offline', tone: 'muted' },
  auth_required: { label: 'Perlu PIN', tone: 'warn' },
  locked: { label: 'Terkunci', tone: 'danger' },
};

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className = '', text = ''): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

export function createRemotePeerView(handlers: RemotePeerViewHandlers) {
  const root = el('section', 'remote-peer-view');
  root.hidden = true;
  root.setAttribute('aria-label', 'Workspace komputer remote');

  const header = el('div', 'remote-peer-header');
  const titleWrap = el('div', 'remote-peer-title-wrap');
  const hostTitle = el('h2', 'remote-peer-title', 'Komputer Remote');
  const hostUrl = el('p', 'remote-peer-url', '');
  const statusBadge = el('span', 'remote-status-chip is-muted', 'Offline');
  titleWrap.append(hostTitle, hostUrl, statusBadge);

  const actions = el('div', 'remote-peer-actions');
  const refreshBtn = createUiButton({
    label: 'Segarkan',
    size: 'sm',
    icon: 'refresh',
    onClick: async () => {
      setButtonBusy(refreshBtn, true, 'Menyegarkan…');
      try { await handlers.onRefresh(); } finally { setButtonBusy(refreshBtn, false); }
    },
  });
  const pinBtn = createUiButton({
    label: 'Masukkan PIN',
    size: 'sm',
    icon: 'lock',
    onClick: () => handlers.onAuthenticatePin(),
  });
  const disconnectBtn = createUiButton({
    label: 'Putus koneksi',
    size: 'sm',
    variant: 'ghost',
    onClick: async () => {
      setButtonBusy(disconnectBtn, true, 'Memutus…');
      try { await handlers.onDisconnect(); } finally { setButtonBusy(disconnectBtn, false); }
    },
  });
  const backBtn = createUiButton({
    label: 'Kembali ke Mac Lokal',
    size: 'sm',
    variant: 'primary',
    icon: 'home',
    onClick: () => handlers.onBackToLocal(),
  });
  actions.append(refreshBtn, pinBtn, disconnectBtn, backBtn);
  header.append(titleWrap, actions);

  const banner = el('p', 'remote-peer-banner', '');
  banner.hidden = true;
  banner.setAttribute('role', 'status');

  const grid = el('div', 'remote-peer-grid');

  const projectsCard = el('div', 'ui-card remote-peer-card');
  projectsCard.append(el('h3', 'remote-peer-card-title', 'Proyek'));
  const projectsList = el('ul', 'remote-peer-list');
  projectsCard.append(projectsList);

  const convsCard = el('div', 'ui-card remote-peer-card');
  convsCard.append(el('h3', 'remote-peer-card-title', 'Percakapan'));
  const convsList = el('div', 'remote-peer-conv-list');
  convsCard.append(convsList);

  const cliCard = el('div', 'ui-card remote-peer-card');
  cliCard.append(el('h3', 'remote-peer-card-title', 'Status CLI'));
  const cliList = el('ul', 'remote-peer-list');
  cliCard.append(cliList);

  const settingsCard = el('div', 'ui-card remote-peer-card');
  settingsCard.append(el('h3', 'remote-peer-card-title', 'Pengaturan host'));
  const settingsList = el('dl', 'remote-peer-meta');
  settingsCard.append(settingsList);

  grid.append(projectsCard, convsCard, cliCard, settingsCard);

  const eventsCard = el('div', 'ui-card remote-peer-card remote-peer-events-card');
  eventsCard.append(el('h3', 'remote-peer-card-title', 'Aktivitas terbaru'));
  const eventsList = el('ul', 'remote-peer-events');
  eventsCard.append(eventsList);

  const commandBar = el('form', 'remote-peer-command-bar');
  const messageInput = createUiInput({
    placeholder: 'Kirim pesan ke percakapan terpilih di komputer tujuan…',
    clearable: true,
    ariaLabel: 'Pesan untuk komputer remote',
  });
  const sendBtn = createUiButton({
    label: 'Kirim pesan',
    type: 'submit',
    variant: 'primary',
    icon: 'arrow-up',
  });
  const stopBtn = createUiButton({
    label: 'Stop',
    type: 'button',
    variant: 'danger',
    icon: 'square',
    onClick: async () => {
      setButtonBusy(stopBtn, true, 'Menghentikan…');
      try { await handlers.onStopTurn(currentSelectedId); } finally { setButtonBusy(stopBtn, false); }
    },
  });
  commandBar.append(messageInput.el, sendBtn, stopBtn);

  let currentSelectedId: string | null = null;
  let currentConnection: PeerConnectionState = 'offline';

  commandBar.addEventListener('submit', async (event) => {
    event.preventDefault();
    const text = messageInput.value.trim();
    if (!text || currentConnection !== 'online') return;
    setButtonBusy(sendBtn, true, 'Mengirim…');
    try {
      await handlers.onSendMessage(currentSelectedId, text);
      messageInput.value = '';
    } finally {
      setButtonBusy(sendBtn, false);
    }
  });

  root.append(header, banner, grid, eventsCard, commandBar);

  function render(state: RemotePeerViewState | null): void {
    if (!state) {
      root.hidden = true;
      return;
    }
    root.hidden = false;
    currentSelectedId = state.selectedConversationId;
    currentConnection = state.connection;

    hostTitle.textContent = state.host.name;
    hostUrl.textContent = state.host.url ?? 'URL host belum tersedia';
    const meta = CONNECTION_LABELS[state.connection];
    statusBadge.textContent = meta.label;
    statusBadge.className = `remote-status-chip is-${meta.tone}`;

    pinBtn.hidden = state.connection === 'online';
    const canSend = state.connection === 'online';
    messageInput.input.disabled = !canSend;
    sendBtn.disabled = !canSend;
    stopBtn.disabled = !canSend;

    if (state.statusMessage) {
      banner.hidden = false;
      banner.textContent = state.statusMessage;
      banner.className = `remote-peer-banner is-${meta.tone}`;
    } else if (state.connection === 'offline') {
      banner.hidden = false;
      banner.textContent = 'Komputer tujuan sedang offline atau tidak dapat dijangkau. Data lokal Anda tetap aman.';
      banner.className = 'remote-peer-banner is-muted';
    } else if (state.connection === 'auth_required') {
      banner.hidden = false;
      banner.textContent = 'Sesi remote berakhir. Masukkan PIN 6 digit untuk melanjutkan.';
      banner.className = 'remote-peer-banner is-warn';
    } else if (state.connection === 'locked') {
      banner.hidden = false;
      banner.textContent = 'Perangkat ini terkunci setelah 3 kali salah PIN. Buka kunci dari Mac tujuan.';
      banner.className = 'remote-peer-banner is-danger';
    } else {
      banner.hidden = true;
      banner.textContent = '';
    }

    const projectNames = new Map(state.workspace.projects.map(p => [p.id, p.name]));

    if (state.workspace.projects.length === 0) {
      projectsList.replaceChildren(el('li', 'remote-peer-empty', 'Belum ada proyek di snapshot host.'));
    } else {
      projectsList.replaceChildren(...state.workspace.projects.map(project => {
        const li = el('li', 'remote-peer-list-item');
        li.append(el('span', 'remote-peer-item-name', project.name), el('span', 'remote-peer-item-sub', project.path));
        return li;
      }));
    }

    if (state.workspace.conversations.length === 0) {
      convsList.replaceChildren(el('p', 'remote-peer-empty', 'Belum ada percakapan di komputer tujuan.'));
    } else {
      convsList.replaceChildren(...state.workspace.conversations.map(conv => {
        const selected = conv.id === state.selectedConversationId;
        const btn = createUiButton({
          variant: 'custom',
          className: `remote-peer-conv-btn${selected ? ' is-active' : ''}`,
          onClick: () => handlers.onSelectConversation?.(conv.id),
        });
        const label = el('span', 'remote-peer-item-name', conv.title || 'Percakapan');
        btn.append(label);
        if (conv.projectId && projectNames.has(conv.projectId)) {
          btn.append(el('span', 'remote-peer-item-sub', projectNames.get(conv.projectId) ?? ''));
        }
        return btn;
      }));
    }

    const cliEntries = Object.entries(state.workspace.cliStatus);
    if (cliEntries.length === 0) {
      cliList.replaceChildren(el('li', 'remote-peer-empty', 'Status CLI belum tersedia.'));
    } else {
      cliList.replaceChildren(...cliEntries.map(([name, info]) => {
        const li = el('li', 'remote-peer-cli-item');
        const lead = el('span', 'remote-peer-cli-name');
        lead.append(createIcon(info.installed ? 'check-circle' : 'alert-circle', { size: 14 }), el('span', '', name));
        const suffix = info.installed ? (info.version ? `Terpasang · ${info.version}` : 'Terpasang') : 'Tidak ditemukan';
        const chip = el('span', `remote-status-chip ${info.installed ? 'is-ok' : 'is-muted'}`, suffix);
        li.append(lead, chip);
        return li;
      }));
    }

    const s = state.workspace.settings;
    settingsList.replaceChildren(
      el('dt', '', 'Nama host'), el('dd', '', s.hostName),
      el('dt', '', 'Agen default'), el('dd', '', s.defaultAgent),
      el('dt', '', 'Folder default'), el('dd', '', s.defaultCwd),
    );

    if (state.events.length === 0) {
      eventsList.replaceChildren(el('li', 'remote-peer-empty', 'Belum ada event streaming terbaru.'));
    } else {
      eventsList.replaceChildren(...state.events.slice(-20).reverse().map(line => el('li', 'remote-peer-event-item', line)));
    }
  }

  return { el: root, render };
}
