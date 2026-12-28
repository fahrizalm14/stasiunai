import { describe, expect, test } from 'bun:test';
import {
  createRemoteClient,
  normalizeRemoteHostUrl,
  parsePairingQrPayload,
} from '../../src/core/remote/client.js';
import {
  parsePendingPairingHandoff,
  parseWorkspaceSnapshot,
} from '../../src/core/remote/handoff.js';
import { createRemotePairingService } from '../../src/core/remote/pairing.js';
import { createRemoteGateway } from '../../src/core/remote/server.js';
import { createMemoryStorage } from '../../src/core/remote/storage.js';
import { createRemoteClientDialog } from '../../src/ui/remote-client-dialog.js';
import { createRemoteController } from '../../src/ui/remote-controller.js';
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

async function waitFor(check: () => boolean, timeoutMs = 2000): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > timeoutMs) throw new Error('Timed out waiting for condition');
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

describe('Remote client URL & QR validation', () => {
  test('accepts HTTPS and loopback HTTP origins while rejecting insecure remote URLs and query tokens', () => {
    expect(normalizeRemoteHostUrl('https://mac-studio.tailnet.ts.net/remote/health')).toBe('https://mac-studio.tailnet.ts.net');
    expect(normalizeRemoteHostUrl('http://127.0.0.1:47821')).toBe('http://127.0.0.1:47821');
    expect(normalizeRemoteHostUrl('http://localhost:47821/')).toBe('http://localhost:47821');

    expect(() => normalizeRemoteHostUrl('http://mac-studio.example.com:47821')).toThrow();
    expect(() => normalizeRemoteHostUrl('https://mac-studio.tailnet.ts.net/?token=abc')).toThrow();
    expect(() => normalizeRemoteHostUrl('https://mac-studio.tailnet.ts.net/#secret')).toThrow();
    expect(() => normalizeRemoteHostUrl('')).toThrow();
  });

  test('parses QR payload matching pairing.ts ({ v: 1, url }) and rejects invalid versions', () => {
    const valid = parsePairingQrPayload(JSON.stringify({
      v: 1,
      hostId: 'host-mac',
      hostName: 'Mac Rumah',
      url: 'https://mac-rumah.tailnet.ts.net',
      challengeId: 'ch-1',
      token: 'tok-1234567890abcdef',
      expiresAt: Date.now() + 60_000,
    }));
    expect(valid.version).toBe(1);
    expect(valid.hostUrl).toBe('https://mac-rumah.tailnet.ts.net');
    expect(valid.challengeId).toBe('ch-1');

    expect(() => parsePairingQrPayload(JSON.stringify({ v: 2 }))).toThrow();
    expect(() => parsePairingQrPayload('not-json')).toThrow();
  });
});

describe('Remote client end-to-end with authenticated gateway', () => {
  test('runs pairing -> local approval -> claim -> 3x PIN lockout -> unlock -> workspace -> deduped events -> command -> logout', async () => {
    const commands: HostCommand[] = [];
    const pairing = createRemotePairingService(createMemoryStorage());
    await pairing.setHostPin('482913');

    const eventStream = [
      { turnId: 'turn-1', seq: 0, eventId: 'e-0' },
      { turnId: 'turn-1', seq: 1, eventId: 'e-1' },
      { turnId: 'turn-1', seq: 1, eventId: 'e-1' },
      { turnId: 'turn-1', seq: 2, eventId: 'e-2' },
    ];

    const gateway = createRemoteGateway({
      pairing,
      isEnabled: () => true,
      getHostInfo: () => ({ id: 'mac-a', name: 'Mac Studio' }),
      getWorkspace: () => ({
        projects: [{ id: 'p1', name: 'StasiunAI', path: '/Users/dev/stasiunai' }],
        conversations: [{ id: 'c1', title: 'Sesi Remote', projectId: 'p1' }],
        cliStatus: { claude: { installed: true, version: '2.1.0' } },
        settings: { defaultAgent: 'claude', defaultCwd: '~', hostName: 'Mac Studio' },
      }),
      getEventsSince: (turnId, fromSeq) => eventStream.filter(ev => ev.turnId === turnId && ev.seq >= fromSeq),
      onCommand: (_deviceId, cmd) => { commands.push(cmd); },
    });

    const challenge = pairing.createPairingChallenge({
      hostId: 'mac-a',
      hostName: 'Mac Studio',
      hostUrl: 'http://127.0.0.1:47821',
    });
    const qr = parsePairingQrPayload(challenge.qrPayload);

    const client = createRemoteClient({
      hostUrl: qr.hostUrl,
      fetchImpl: (input, init) => gateway.handleRequest(new Request(input, init)),
    });

    const health = await client.checkHealth();
    expect(health.ok).toBe(true);
    expect(health.data?.requiresPairing).toBe(true);

    // Request pairing and verify claim stays pending until explicit local approval.
    const reqRes = await client.requestPairing(qr, 'iPhone 16');
    expect(reqRes.ok).toBe(true);
    const pendingClaim = await client.claimPairing(qr.challengeId, qr.token);
    expect(pendingClaim.pending).toBe(true);

    const approved = await pairing.approvePairing(qr.challengeId);
    gateway.publishApprovedPairing(qr.challengeId, qr.token, approved.device.id, approved.deviceToken);

    const claimRes = await client.claimPairing(qr.challengeId, qr.token);
    expect(claimRes.ok).toBe(true);
    expect(claimRes.data?.deviceId).toBe(approved.device.id);

    // 3 wrong PINs lock only this device.
    expect((await client.authenticateWithPin('000001')).remainingAttempts).toBe(2);
    expect((await client.authenticateWithPin('000002')).remainingAttempts).toBe(1);
    const locked = await client.authenticateWithPin('000003');
    expect(locked.status).toBe(423);
    expect(locked.code).toBe('DEVICE_LOCKED');

    // Unlock from local host and authenticate with valid PIN.
    await pairing.unlockDevice(approved.device.id);
    const authOk = await client.authenticateWithPin('482913');
    expect(authOk.ok).toBe(true);
    expect(authOk.data?.sessionToken).toBeTruthy();

    const ws = await client.fetchWorkspace();
    expect(ws.ok).toBe(true);
    expect(ws.data?.workspace.conversations[0]?.title).toBe('Sesi Remote');

    // Reconnect deduplication accepts each sequence once even when host replays seq 1.
    const firstBatch = await client.fetchEventsSince('turn-1');
    expect(firstBatch.ok).toBe(true);
    expect(firstBatch.data?.events.map(e => e.seq)).toEqual([0, 1, 2]);
    const secondBatch = await client.fetchEventsSince('turn-1');
    expect(secondBatch.ok).toBe(true);
    expect(secondBatch.data?.events).toEqual([]);

    const cmdRes = await client.sendCommand({ type: 'stop_turn', payload: { turnId: 'turn-1' } });
    expect(cmdRes.ok).toBe(true);
    expect(commands).toEqual([{ type: 'stop_turn', payload: { turnId: 'turn-1' } }]);

    const logoutRes = await client.logout();
    expect(logoutRes.ok).toBe(true);
    expect((await client.fetchWorkspace()).status).toBe(401);
  });
});

describe('Handoff helpers & controller live sync', () => {
  test('validates workspace snapshots and token-free pending pairing handoffs', () => {
    const ws = parseWorkspaceSnapshot(JSON.stringify({
      projects: [{ id: 'p1', name: 'App', path: '/Users/dev/app' }, { bad: true }],
      conversations: [{ id: 'c1', title: 'Chat', projectId: 'p1' }],
      cliStatus: { claude: { installed: true, version: '2.0' } },
      settings: { defaultAgent: 'codex', defaultCwd: '/Users/dev', hostName: 'Mac Mini' },
    }), 'Fallback');
    expect(ws.projects).toHaveLength(1);
    expect(ws.settings.defaultAgent).toBe('codex');

    const bad = parsePendingPairingHandoff('{"challengeId":"c1"}');
    expect(bad).toBeNull();
    const ok = parsePendingPairingHandoff(JSON.stringify({
      challengeId: 'c1',
      deviceName: 'MacBook',
      expiresAt: 9999999999,
      status: 'pending',
      updatedAt: 100,
    }));
    expect(ok?.status).toBe('pending');
  });

  test('persists workspace.json only once Remote is enabled/used and marks running turns interrupted on reboot', async () => {
    const { platform, files } = createMemoryPlatform();
    const wsPath = '/Users/tester/.stasiunai/remote/workspace.json';

    const boot1 = createRemoteController({ bootId: 'boot-1', defaultHostName: 'Mac Satu' });
    await boot1.init(platform);

    // Disabled and unused by default: workspace.json must not be written.
    boot1.syncLocalWorkspace({
      projects: [{ id: 'p1', name: 'Proyek', path: '/Users/tester/p1' }],
      conversations: [{ id: 'c1', title: 'Chat 1', projectId: 'p1' }],
      cliStatus: {},
      settings: { defaultAgent: 'claude', defaultCwd: '~', hostName: 'Mac Satu' },
    });
    await waitFor(() => !files.has(wsPath), 50);
    expect(files.has(wsPath)).toBe(false);

    // Enable Remote: subsequent sync writes workspace.json.
    await boot1.settingsHandlers.onSetEnabled(true);
    boot1.syncLocalWorkspace({
      projects: [{ id: 'p1', name: 'Proyek', path: '/Users/tester/p1' }],
      conversations: [{ id: 'c1', title: 'Chat 1', projectId: 'p1' }],
      cliStatus: {},
      settings: { defaultAgent: 'claude', defaultCwd: '~', hostName: 'Mac Satu' },
    });
    await waitFor(() => files.has(wsPath));
    expect(files.has(wsPath)).toBe(true);
    expect(boot1.isLocalHostActive()).toBe(true);

    // Track one running turn and one finished turn across reboot.
    await boot1.syncRunningTurns([
      { turnId: 't-active', conversationId: 'c1', assistantMessageId: 'm1', agent: 'claude', lastSeq: 3, status: 'running' },
      { turnId: 't-done', conversationId: 'c1', assistantMessageId: 'm0', agent: 'claude', lastSeq: 2, status: 'running' },
    ]);
    await boot1.syncRunningTurns([
      { turnId: 't-active', conversationId: 'c1', assistantMessageId: 'm1', agent: 'claude', lastSeq: 5, status: 'running' },
    ]);

    const interruptedSeen: string[] = [];
    const boot2 = createRemoteController({
      bootId: 'boot-2',
      defaultHostName: 'Mac Satu',
      onInterruptedTurns: (turns) => { interruptedSeen.push(...turns.map(t => t.turnId)); },
    });
    await boot2.init(platform);
    expect(interruptedSeen).toEqual(['t-active']);
  });

  test('remote client dialog completes pairing -> claim -> PIN and reports invalid PIN', async () => {
    const pairing = createRemotePairingService(createMemoryStorage());
    await pairing.setHostPin('654321');
    const gateway = createRemoteGateway({
      pairing,
      isEnabled: () => true,
      getHostInfo: () => ({ id: 'mac-peer', name: 'Mac Kantor' }),
      getWorkspace: () => ({
        projects: [],
        conversations: [],
        cliStatus: {},
        settings: { defaultAgent: 'claude', defaultCwd: '~', hostName: 'Mac Kantor' },
      }),
    });
    const challenge = pairing.createPairingChallenge({
      hostId: 'mac-peer',
      hostName: 'Mac Kantor',
      hostUrl: 'http://127.0.0.1:47821',
    });

    await withDOM(async () => {
      const mount = document.createElement('div');
      let pairedHostId = '';
      const dialog = createRemoteClientDialog(mount, {
        fetchImpl: (input, init) => gateway.handleRequest(new Request(input, init)),
        onHostPaired: (host) => { pairedHostId = host.id; },
      });

      dialog.open();
      const inputs = [...mount.querySelectorAll('input')];
      const qrInput = inputs[1] as HTMLInputElement;
      const pinInput = inputs[2] as HTMLInputElement;
      qrInput.value = challenge.qrPayload;

      const buttons = [...mount.querySelectorAll('button')];
      const findBtn = (label: string) => buttons.find(b => b.textContent?.trim() === label)!;

      findBtn('Minta pairing').dispatchEvent(new Event('click', { bubbles: true }));
      await waitFor(() => mount.textContent?.includes('Permintaan dikirim') ?? false);

      const approved = await pairing.approvePairing(challenge.id);
      gateway.publishApprovedPairing(challenge.id, challenge.token, approved.device.id, approved.deviceToken);

      findBtn('Cek persetujuan').dispatchEvent(new Event('click', { bubbles: true }));
      await waitFor(() => mount.textContent?.includes('Pairing disetujui') ?? false);

      pinInput.value = '111111';
      findBtn('Masuk dengan PIN').dispatchEvent(new Event('click', { bubbles: true }));
      await waitFor(() => mount.textContent?.includes('Sisa percobaan: 2') ?? false);
      expect(pairedHostId).toBe('');
      expect(mount.textContent).toContain('Sisa percobaan: 2');

      pinInput.value = '654321';
      findBtn('Masuk dengan PIN').dispatchEvent(new Event('click', { bubbles: true }));
      await waitFor(() => pairedHostId === 'mac-peer');
      expect(pairedHostId).toBe('mac-peer');
    });
  });
});
