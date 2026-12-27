import { describe, expect, test } from 'bun:test';
import { createRemoteController } from '../../src/ui/remote-controller.js';
import { createRemotePeerView } from '../../src/ui/remote-peer-view.js';
import type { HostCommand } from '../../src/core/remote/host-manager.js';
import type { Platform } from '../../src/platform/contract.js';
import { withDOM } from '../ui/dom-fixture.js';

function createMemoryPlatform(home = '/Users/tester'): { platform: Platform; files: Map<string, string> } {
  const files = new Map<string, string>();
  const platform = {
    kind: 'bridge',
    fs: {
      home: async () => home,
      exists: async (path: string) => files.has(path),
      readText: async (path: string) => files.get(path) ?? '',
      writeText: async (path: string, data: string) => { files.set(path, data); },
      mkdirp: async () => {},
    },
    proc: {
      run: async () => ({ code: 0, stdout: '', stderr: '' }),
    },
  } as unknown as Platform;
  return { platform, files };
}

describe('Remote peer view and controller multi-Mac management', () => {
  test('renders isolated peer workspace safely via textContent and toggles input states by connection', async () => {
    await withDOM(async () => {
      let sent: Array<{ convId: string | null; text: string }> = [];
      let stopped: Array<string | null> = [];
      let selected: string[] = [];
      let backClicked = false;

      const view = createRemotePeerView({
        onRefresh: () => {},
        onSendMessage: (convId, text) => { sent.push({ convId, text }); },
        onStopTurn: (convId) => { stopped.push(convId); },
        onAuthenticatePin: () => {},
        onDisconnect: () => {},
        onBackToLocal: () => { backClicked = true; },
        onSelectConversation: (convId) => { selected.push(convId); },
      });

      const xssTitle = '<img src=x onerror=alert(1)>Mac Kantor';
      view.render({
        host: {
          id: 'mac-kantor',
          name: xssTitle,
          url: 'https://mac-kantor.tailnet.ts.net',
          status: 'online',
          activeDevices: 1,
          isLocal: false,
        },
        connection: 'online',
        workspace: {
          projects: [{ id: 'p1', name: 'Proyek A', path: '/Users/dev/a' }],
          conversations: [{ id: 'c1', title: 'Chat Remote 1', projectId: 'p1' }],
          cliStatus: {
            claude: { installed: true, version: '2.1.0' },
            codex: { installed: false },
          },
          settings: { defaultAgent: 'claude', defaultCwd: '~', hostName: 'Mac Kantor' },
        },
        selectedConversationId: 'c1',
        events: ['turn-1 · seq 2'],
      });

      expect(view.el.hidden).toBe(false);
      // Title is escaped as textContent (no <img> element created).
      expect(view.el.querySelector('img')).toBeNull();
      expect(view.el.textContent).toContain(xssTitle);
      expect(view.el.textContent).toContain('Proyek A');
      expect(view.el.textContent).toContain('Chat Remote 1');
      expect(view.el.textContent).toContain('Terpasang · 2.1.0');
      expect(view.el.textContent).toContain('Tidak ditemukan');

      const buttons = [...view.el.querySelectorAll('button')];
      const convBtn = buttons.find(b => b.textContent?.includes('Chat Remote 1'))!;
      convBtn.dispatchEvent(new Event('click', { bubbles: true }));
      expect(selected).toEqual(['c1']);

      const input = view.el.querySelector('input') as HTMLInputElement;
      input.value = 'lanjutkan tes';
      const form = view.el.querySelector('form')!;
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      await new Promise(resolve => setTimeout(resolve, 10));
      expect(sent).toEqual([{ convId: 'c1', text: 'lanjutkan tes' }]);

      const stopBtn = buttons.find(b => b.textContent?.trim() === 'Stop')!;
      stopBtn.dispatchEvent(new Event('click', { bubbles: true }));
      expect(stopped).toEqual(['c1']);

      const backBtn = buttons.find(b => b.textContent?.trim() === 'Kembali ke Mac Lokal')!;
      backBtn.dispatchEvent(new Event('click', { bubbles: true }));
      expect(backClicked).toBe(true);

      // When locked, banner appears and send/stop controls are disabled.
      view.render({
        host: {
          id: 'mac-kantor',
          name: 'Mac Kantor',
          url: 'https://mac-kantor.tailnet.ts.net',
          status: 'offline',
          activeDevices: 0,
          isLocal: false,
        },
        connection: 'locked',
        workspace: {
          projects: [],
          conversations: [],
          cliStatus: {},
          settings: { defaultAgent: 'claude', defaultCwd: '~', hostName: 'Mac Kantor' },
        },
        selectedConversationId: null,
        events: [],
      });
      expect(view.el.textContent).toContain('terkunci setelah 3 kali salah PIN');
      expect((view.el.querySelector('input') as HTMLInputElement).disabled).toBe(true);
    });
  });

  test('manages peer CRUD, drains queued remote commands, and publishes bounded events', async () => {
    const { platform, files } = createMemoryPlatform();
    const receivedCommands: Array<{ deviceId: string; command: HostCommand }> = [];
    const controller = createRemoteController({
      defaultHostName: 'Mac Lokal',
      onRemoteCommand: (deviceId, command) => {
        receivedCommands.push({ deviceId, command });
      },
    });
    await controller.init(platform);
    const dir = controller.getStorageDir();

    await controller.addPeerHost({
      id: 'peer-1',
      name: 'Mac Lama',
      url: 'https://mac-lama.tailnet.ts.net',
      status: 'offline',
      activeDevices: 0,
      isLocal: false,
    });
    expect(controller.hasPeerHosts()).toBe(true);
    expect(controller.listPeerHosts()).toHaveLength(1);

    const updated = await controller.updatePeerHost('peer-1', {
      name: 'Mac Baru',
      url: 'https://mac-baru.tailnet.ts.net/remote/health',
    });
    expect(updated?.name).toBe('Mac Baru');
    expect(updated?.url).toBe('https://mac-baru.tailnet.ts.net');

    await expect(controller.updatePeerHost('peer-1', { url: 'http://insecure.example.com' })).rejects.toThrow();

    // Switch to peer, then remove it -> controller switches safely back to local host.
    controller.switcherHandlers.onSelectHost('peer-1');
    expect(controller.isLocalHostActive()).toBe(false);
    await controller.removePeerHost('peer-1');
    expect(controller.hasPeerHosts()).toBe(false);
    expect(controller.isLocalHostActive()).toBe(true);

    // Queue commands directly into commands.json and drain once.
    files.set(`${dir}/commands.json`, JSON.stringify([
      {
        id: 'cmd-1',
        deviceId: 'dev-1',
        command: { type: 'send_message', payload: { text: 'halo' } },
        createdAt: Date.now(),
      },
    ]));
    const count = await controller.drainRemoteCommands();
    expect(count).toBe(1);
    expect(receivedCommands).toHaveLength(1);
    expect(receivedCommands[0]?.command.type).toBe('send_message');
    expect(files.get(`${dir}/commands.json`)).toBe('[]');

    // Draining again returns 0 (no replay).
    expect(await controller.drainRemoteCommands()).toBe(0);

    // Events are NOT written while Remote is disabled and unused.
    await controller.publishRemoteEvents([{ turnId: 't1', seq: 0 }]);
    expect(files.has(`${dir}/events.json`)).toBe(false);

    // After Remote is enabled, events are persisted boundedly (MAX_SYNC_EVENTS = 250).
    await controller.settingsHandlers.onSetEnabled(true);
    const bigBatch = Array.from({ length: 300 }, (_, i) => ({ turnId: 't1', seq: i }));
    await controller.publishRemoteEvents(bigBatch);
    const persisted = JSON.parse(files.get(`${dir}/events.json`) ?? '[]') as Array<{ seq: number }>;
    expect(persisted.length).toBe(250);
    expect(persisted.at(-1)?.seq).toBe(299);
  });
});
