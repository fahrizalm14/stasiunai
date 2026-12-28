import { describe, expect, test } from 'bun:test';
import { createRemoteHostManager, type HostCommand } from '../../src/core/remote/host-manager.js';
import { createRemoteHostSwitcher } from '../../src/ui/remote-host-switcher.js';
import { createRemoteSettings } from '../../src/ui/settings-remote.js';
import { createDefaultRemoteSettings } from '../../src/core/remote/settings.js';
import { withDOM } from '../ui/dom-fixture.js';
import type { RemoteDeviceRecord } from '../../src/core/remote/types.js';

function click(el: EventTarget | null | undefined): void {
  if (!el) throw new Error('Expected element to click');
  el.dispatchEvent(new Event('click', { bubbles: true }));
}

describe('Multi-host manager & strict isolation', () => {
  test('stays hidden before Remote is used and becomes visible once enabled or paired', () => {
    const manager = createRemoteHostManager({
      localHost: { id: 'mac-a', name: 'Mac Rumah' },
      remoteUsed: false,
    });
    expect(manager.isVisible()).toBe(false);

    manager.markUsed(true);
    expect(manager.isVisible()).toBe(true);

    const managerWithPeer = createRemoteHostManager({
      localHost: { id: 'mac-a', name: 'Mac Rumah' },
      remoteUsed: false,
    });
    expect(managerWithPeer.isVisible()).toBe(false);
    managerWithPeer.upsertHost({ id: 'mac-b', name: 'Mac Kantor', status: 'online' });
    expect(managerWithPeer.isVisible()).toBe(true);
  });

  test('switching between two Macs isolates projects, chats, CLI status, settings, and commands', async () => {
    const dispatched: Array<{ hostId: string; command: HostCommand }> = [];
    const manager = createRemoteHostManager({
      localHost: { id: 'mac-a', name: 'Mac Rumah' },
      remoteUsed: true,
      onDispatch: (hostId, command) => { dispatched.push({ hostId, command }); },
    });
    manager.upsertHost({ id: 'mac-b', name: 'Mac Kantor', status: 'online' });

    manager.setWorkspace('mac-a', {
      projects: [{ id: 'p-a', name: 'Proyek Rumah', path: '/Users/rumah/app' }],
      conversations: [{ id: 'c-a', title: 'Chat Rumah', projectId: 'p-a' }],
      cliStatus: { claude: { installed: true, version: '2.1.0' } },
      settings: { defaultAgent: 'claude', defaultCwd: '/Users/rumah/app', hostName: 'Mac Rumah' },
    });

    manager.setWorkspace('mac-b', {
      projects: [{ id: 'p-b', name: 'Proyek Kantor', path: '/Users/kantor/api' }],
      conversations: [{ id: 'c-b', title: 'Chat Kantor', projectId: 'p-b' }],
      cliStatus: { codex: { installed: true, version: '1.0.0' } },
      settings: { defaultAgent: 'codex', defaultCwd: '/Users/kantor/api', hostName: 'Mac Kantor' },
    });

    // Active host is Mac A.
    expect(manager.getWorkspace().projects.map(p => p.id)).toEqual(['p-a']);
    await expect(manager.dispatchToHost('mac-b', { type: 'stop_turn', payload: { turnId: 't-b' } })).rejects.toThrow();

    await manager.dispatchToHost('mac-a', { type: 'send_message', payload: { text: 'halo rumah' } });
    expect(dispatched).toEqual([{ hostId: 'mac-a', command: { type: 'send_message', payload: { text: 'halo rumah' } } }]);

    // Switch to Mac B and confirm no Mac A data leaks.
    const switched = manager.switchHost('mac-b');
    expect(switched.host.name).toBe('Mac Kantor');
    expect(switched.workspace.projects.map(p => p.id)).toEqual(['p-b']);
    expect(switched.workspace.conversations.map(c => c.id)).toEqual(['c-b']);
    expect(switched.workspace.cliStatus.claude).toBeUndefined();
    expect(switched.workspace.cliStatus.codex?.installed).toBe(true);
    expect(switched.workspace.settings.defaultAgent).toBe('codex');

    await manager.dispatchToHost('mac-b', { type: 'approve', payload: { id: 'req-1' } });
    expect(dispatched[1]).toEqual({ hostId: 'mac-b', command: { type: 'approve', payload: { id: 'req-1' } } });

    // Offline remote host rejects commands.
    manager.setHostStatus('mac-b', 'offline');
    await expect(manager.dispatchToHost('mac-b', { type: 'stop_turn', payload: {} })).rejects.toThrow('offline');
  });
});

describe('Remote sidebar switcher & settings UI', () => {
  test('sidebar switcher stays hidden until Remote used, then exposes host switch and device actions', async () => withDOM(async (mount) => {
    let visible = false;
    let activeHostId = 'mac-a';
    const actions: string[] = [];
    const devices: RemoteDeviceRecord[] = [
      { id: 'd1', name: 'iPhone', pairedAt: 1, lastSeenAt: 2, connected: true, locked: false, failedAttempts: 0, revoked: false },
      { id: 'd2', name: 'iPad', pairedAt: 1, lastSeenAt: 2, connected: false, locked: true, failedAttempts: 3, revoked: false },
    ];

    const switcher = createRemoteHostSwitcher({
      isVisible: () => visible,
      listHosts: () => [
        { id: 'mac-a', name: 'Mac Rumah', status: 'local', isLocal: true },
        { id: 'mac-b', name: 'Mac Kantor', status: 'online' },
      ],
      getActiveHostId: () => activeHostId,
      onSelectHost: (id) => { activeHostId = id; actions.push(`host:${id}`); },
      listDevices: () => devices,
      activeDeviceCount: () => devices.filter(d => d.connected && !d.locked && !d.revoked).length,
      onDisconnectDevice: (id) => {
        const dev = devices.find(d => d.id === id);
        if (dev) dev.connected = false;
        actions.push(`disconnect:${id}`);
      },
      onDisconnectAll: () => {
        for (const dev of devices) dev.connected = false;
        actions.push('disconnect-all');
      },
      onRevokeDevice: (id) => {
        const dev = devices.find(d => d.id === id);
        if (dev) { dev.revoked = true; dev.connected = false; }
        actions.push(`revoke:${id}`);
      },
      onRemoveDevice: (id) => {
        devices.splice(devices.findIndex(d => d.id === id), 1);
        actions.push(`remove:${id}`);
      },
      onUnlockDevice: (id) => {
        const dev = devices.find(d => d.id === id);
        if (dev) { dev.locked = false; dev.failedAttempts = 0; }
        actions.push(`unlock:${id}`);
      },
    }, mount);
    mount.append(switcher.el);

    expect(switcher.el.hidden).toBe(true);
    visible = true;
    switcher.render();
    expect(switcher.el.hidden).toBe(false);
    expect(switcher.trigger.textContent).toContain('Mac Rumah');
    expect(switcher.trigger.textContent).toContain('1');

    click(switcher.trigger);
    const popover = mount.querySelector('.remote-popover') as HTMLElement;
    expect(popover).not.toBeNull();
    expect(popover.textContent).toContain('Mac Kantor');
    expect(popover.textContent).toContain('iPhone');
    expect(popover.textContent).toContain('iPad');
    expect(popover.textContent).not.toContain('Hubungkan ke Mac lain');

    const buttons = Array.from(popover.querySelectorAll('button'));
    click(buttons.find(b => b.textContent?.includes('Buka kunci')));
    await Promise.resolve();
    expect(actions).toContain('unlock:d2');

    const buttons2 = Array.from(popover.querySelectorAll('button'));
    click(buttons2.find(b => b.textContent?.includes('Putuskan') && !b.textContent?.includes('semua')));
    await Promise.resolve();
    expect(actions).toContain('disconnect:d1');

    // Revoke requires in-page confirmation.
    const revokeBtn = Array.from(popover.querySelectorAll('button')).find(b => b.textContent === 'Cabut');
    click(revokeBtn);
    expect(actions).not.toContain('revoke:d1');
    const confirmRevokeBtn = Array.from(popover.querySelectorAll('button')).find(b => b.textContent === 'Ya, cabut');
    click(confirmRevokeBtn);
    await Promise.resolve();
    expect(actions).toContain('revoke:d1');

    const byLabel = (label: string) => Array.from(popover.querySelectorAll('button')).find(b => b.textContent === label);
    click(byLabel('Hapus'));
    if (!actions.includes('remove:d1')) click(byLabel('Ya, hapus'));
    await Promise.resolve();
    expect(actions).toContain('remove:d1');
    expect(popover.textContent).not.toContain('iPhone');

    switcher.close();
  }));

  test('settings remote page defaults off, renders QR as safe img data URI, and sends secret-free Side chat prompt', async () => withDOM(async () => {
    const state = createDefaultRemoteSettings('Mac Studio');
    let sideChatPrompt = '';
    let connectPeerCalls = 0;

    const page = createRemoteSettings({
      getState: () => ({ ...state }),
      getTailscaleStatus: async () => ({
        installed: true,
        loggedIn: true,
        backendState: 'Running',
        dnsName: 'mac-studio.tailnet.ts.net',
        funnelEnabled: true,
        funnelUrl: 'https://mac-studio.tailnet.ts.net',
        binaryPath: '/opt/homebrew/bin/tailscale',
      }),
      onSetEnabled: async (enabled) => {
        state.enabled = enabled;
        state.used = true;
        return { state: { ...state }, localAccessPreserved: true };
      },
      onUpdate: async (patch) => {
        Object.assign(state, patch);
        return { ...state };
      },
      hasPin: () => false,
      onSetPin: async () => {},
      onCreatePairingChallenge: async () => ({
        id: 'ch-1',
        qrPayload: '{"v":1,"hostId":"h1","token":"secret-qr-token"}',
        expiresAt: Date.now() + 300_000,
        hostUrl: 'https://mac-studio.tailnet.ts.net',
      }),
      listDevices: () => [],
      onDisconnectDevice: async () => {},
      onDisconnectAll: async () => {},
      onRevokeDevice: async () => {},
      onRemoveDevice: async () => {},
      onUnlockDevice: async () => {},
      onOpenSideChat: (prompt) => { sideChatPrompt = prompt; },
      onConnectPeer: () => { connectPeerCalls += 1; },
    });

    await page.show();
    const enableSwitch = Array.from(page.el.querySelectorAll('button'))
      .find(b => b.id === 'remote-enabled' || b.getAttribute('id') === 'remote-enabled') as HTMLButtonElement | undefined;
    expect(enableSwitch).toBeDefined();
    expect(enableSwitch?.getAttribute('aria-checked')).toBe('false');
    expect(page.el.textContent).toContain('https://mac-studio.tailnet.ts.net');

    // Generate QR pairing and verify it renders as a safe SVG data-URI <img>.
    const qrBtn = Array.from(page.el.querySelectorAll('button')).find(b => b.textContent?.includes('Buat QR pairing'));
    click(qrBtn);
    await Promise.resolve();
    await Promise.resolve();
    const qrImg = page.el.querySelector('.settings-remote-qr') as HTMLImageElement | null;
    expect(qrImg).not.toBeNull();
    expect(qrImg?.tagName?.toLowerCase() ?? (qrImg as unknown as { tag?: string })?.tag).toBe('img');
    expect(qrImg?.src.startsWith('data:image/svg+xml;charset=utf-8,')).toBe(true);

    // Side chat prompt must exclude QR pairing secret token.
    const sideChatBtn = Array.from(page.el.querySelectorAll('button')).find(b => b.textContent?.includes('Bantuan Side chat'));
    click(sideChatBtn);
    expect(sideChatPrompt).toContain('https://mac-studio.tailnet.ts.net');
    expect(sideChatPrompt).not.toContain('secret-qr-token');

    // Connecting to another Mac lives here as an optional action, not in the sidebar popover.
    click(Array.from(page.el.querySelectorAll('button')).find(b => b.textContent === 'Hubungkan…'));
    expect(connectPeerCalls).toBe(1);
  }));

  test('a pairing request arriving while the page is open shows Setujui without losing typed input', async () => withDOM(async () => {
    let pending: { challengeId: string; deviceName: string; expiresAt: number } | null = null;
    const approved: string[] = [];
    const page = createRemoteSettings({
      getState: () => createDefaultRemoteSettings('Mac Studio'),
      getTailscaleStatus: async () => ({
        installed: true, loggedIn: true, backendState: 'Running', dnsName: null,
        funnelEnabled: false, funnelUrl: null, binaryPath: null,
      }),
      onSetEnabled: async () => ({ state: createDefaultRemoteSettings('Mac Studio'), localAccessPreserved: true }),
      onUpdate: async () => createDefaultRemoteSettings('Mac Studio'),
      hasPin: () => true,
      onSetPin: async () => {},
      onCreatePairingChallenge: async () => { throw new Error('unused'); },
      getPendingPairing: () => pending,
      onApprovePairing: async (id) => { approved.push(id); pending = null; },
      listDevices: () => [],
      onDisconnectDevice: async () => {},
      onDisconnectAll: async () => {},
      onRevokeDevice: async () => {},
      onRemoveDevice: async () => {},
      onUnlockDevice: async () => {},
    });
    await page.show();
    const button = (label: string) => Array.from(page.el.querySelectorAll('button')).find(b => b.textContent === label);
    const pin = () => Array.from(page.el.querySelectorAll('input')).find(i => i.id === 'remote-pin') as HTMLInputElement;
    expect(button('Setujui')).toBeUndefined();
    pin().value = '123';

    pending = { challengeId: 'pair-1', deviceName: 'iPhone', expiresAt: Date.now() + 60_000 };
    page.refresh();
    expect(page.el.textContent).toContain('Permintaan masuk: iPhone');
    expect(pin().value).toBe('123');

    click(button('Setujui'));
    await Promise.resolve();
    await Promise.resolve();
    expect(approved).toEqual(['pair-1']);
    expect(button('Setujui')).toBeUndefined();
  }));
});
