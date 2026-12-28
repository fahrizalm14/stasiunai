import { describe, expect, test } from 'bun:test';
import { createRemoteGateway, type RemoteSocket } from '../../src/core/remote/server.js';
import { createRemotePairingService } from '../../src/core/remote/pairing.js';
import { createMemoryStorage } from '../../src/core/remote/storage.js';
import { createRemoteController } from '../../src/ui/remote-controller.js';
import type { HostCommand } from '../../src/core/remote/host-manager.js';
import type { Platform } from '../../src/platform/contract.js';

describe('Authenticated Remote HTTP/WebSocket gateway', () => {
  function setup(enabled = true) {
    let isEnabled = enabled;
    const commands: Array<{ deviceId: string; command: HostCommand }> = [];
    let gateway: ReturnType<typeof createRemoteGateway> | null = null;
    const pairing = createRemotePairingService(createMemoryStorage(), {
      onTerminateConnections: (ids) => { gateway?.terminateDevices(ids); },
    });
    gateway = createRemoteGateway({
      pairing,
      isEnabled: () => isEnabled,
      getHostInfo: () => ({ id: 'host-1', name: 'Mac Studio' }),
      getWorkspace: () => ({
        projects: [{ id: 'p1', name: 'StasiunAI', path: '/Users/test/stasiunai' }],
        conversations: [{ id: 'c1', title: 'Chat Utama', projectId: 'p1' }],
        cliStatus: { claude: { installed: true, version: '2.1.0' } },
        settings: { defaultAgent: 'claude', defaultCwd: '~', hostName: 'Mac Studio' },
      }),
      getEventsSince: (turnId, fromSeq) => [
        { turnId, seq: fromSeq, eventId: `ev-${fromSeq}` },
        { turnId, seq: fromSeq + 1, eventId: `ev-${fromSeq + 1}` },
      ],
      onCommand: (deviceId, command) => { commands.push({ deviceId, command }); },
    });
    return {
      pairing,
      gateway,
      commands,
      setEnabled: (next: boolean) => { isEnabled = next; },
    };
  }

  test('rejects URL-only access on data, events, commands, WS, and PIN attempts', async () => {
    const { pairing, gateway } = setup(true);
    await pairing.setHostPin('123456');

    const health = await gateway.handleRequest(new Request('http://127.0.0.1/remote/health'));
    expect(health.status).toBe(200);
    const healthJson = await health.json() as { requiresPairing: boolean; projects?: unknown };
    expect(healthJson.requiresPairing).toBe(true);
    expect(healthJson.projects).toBeUndefined();

    for (const req of [
      new Request('http://127.0.0.1/remote/workspace'),
      new Request('http://127.0.0.1/remote/events?turnId=t1&fromSeq=0'),
      new Request('http://127.0.0.1/remote/command', { method: 'POST', body: JSON.stringify({ type: 'stop_turn', payload: {} }) }),
      new Request('http://127.0.0.1/remote/auth/pin', { method: 'POST', body: JSON.stringify({ pin: '123456' }) }),
    ]) {
      const res = await gateway.handleRequest(req);
      expect(res.status).toBe(401);
    }

    const wsAuth = await gateway.authorizeWebSocket(new Request('http://127.0.0.1/remote/ws'));
    expect(wsAuth.ok).toBe(false);
    if (!wsAuth.ok) expect(wsAuth.response.status).toBe(401);
  });

  test('blocks remote endpoints while Remote is disabled by default', async () => {
    const { gateway } = setup(false);
    const health = await gateway.handleRequest(new Request('http://127.0.0.1/remote/health'));
    expect(health.status).toBe(200);
    expect(((await health.json()) as { enabled: boolean }).enabled).toBe(false);

    const ws = await gateway.handleRequest(new Request('http://127.0.0.1/remote/workspace'));
    expect(ws.status).toBe(503);
  });

  test('executes full QR pairing, approval, PIN auth, commands, events, and kills live WS on revoke', async () => {
    const { pairing, gateway, commands } = setup(true);
    await pairing.setHostPin('246810');

    const challenge = pairing.createPairingChallenge({
      hostId: 'host-1',
      hostName: 'Mac Studio',
      hostUrl: 'https://mac.tailnet.ts.net',
    });

    // Remote device requests pairing.
    const pairReq = await gateway.handleRequest(new Request('http://127.0.0.1/remote/pair/request', {
      method: 'POST',
      body: JSON.stringify({ token: challenge.token, deviceName: 'iPhone 16' }),
    }));
    expect(pairReq.status).toBe(200);
    expect(pairing.getPendingPairing()?.deviceName).toBe('iPhone 16');

    // Local host approves and publishes the one-time token for claiming.
    const approved = await pairing.approvePairing(challenge.id);
    gateway.publishApprovedPairing(challenge.id, challenge.token, approved.device.id, approved.deviceToken);

    // Wrong pairing token cannot claim.
    const badClaim = await gateway.handleRequest(new Request(`http://127.0.0.1/remote/pair/claim?challengeId=${challenge.id}`, {
      headers: { 'x-stasiun-pairing-token': 'wrong-token' },
    }));
    expect(badClaim.status).toBe(401);

    // Valid claim succeeds once, then is removed.
    const goodClaim = await gateway.handleRequest(new Request(`http://127.0.0.1/remote/pair/claim?challengeId=${challenge.id}`, {
      headers: { 'x-stasiun-pairing-token': challenge.token },
    }));
    expect(goodClaim.status).toBe(200);
    const claimed = await goodClaim.json() as { deviceId: string; deviceToken: string };
    expect(claimed.deviceToken).toBe(approved.deviceToken);

    // Authenticate with PIN.
    const pinRes = await gateway.handleRequest(new Request('http://127.0.0.1/remote/auth/pin', {
      method: 'POST',
      headers: { 'x-stasiun-device-token': claimed.deviceToken },
      body: JSON.stringify({ pin: '246810' }),
    }));
    expect(pinRes.status).toBe(200);
    const pinJson = await pinRes.json() as { sessionToken: string };

    const headers = {
      'x-stasiun-device-token': claimed.deviceToken,
      'x-stasiun-session-token': pinJson.sessionToken,
    };

    // Workspace, events, command all pass with valid auth.
    const wsRes = await gateway.handleRequest(new Request('http://127.0.0.1/remote/workspace', { headers }));
    expect(wsRes.status).toBe(200);
    expect(((await wsRes.json()) as { workspace: { projects: Array<{ id: string }> } }).workspace.projects[0]?.id).toBe('p1');

    const evRes = await gateway.handleRequest(new Request('http://127.0.0.1/remote/events?turnId=t1&fromSeq=5', { headers }));
    expect(evRes.status).toBe(200);
    expect(((await evRes.json()) as { events: Array<{ seq: number }> }).events.map(e => e.seq)).toEqual([5, 6]);

    const cmdRes = await gateway.handleRequest(new Request('http://127.0.0.1/remote/command', {
      method: 'POST',
      headers,
      body: JSON.stringify({ type: 'stop_turn', payload: { turnId: 't1' } }),
    }));
    expect(cmdRes.status).toBe(200);
    expect(commands).toEqual([{ deviceId: claimed.deviceId, command: { type: 'stop_turn', payload: { turnId: 't1' } } }]);

    // Tracked socket closes immediately on revoke.
    let closedCode: number | undefined;
    const mockSocket: RemoteSocket = {
      send: () => {},
      close: (code) => { closedCode = code; },
    };
    gateway.trackSocket(claimed.deviceId, mockSocket);
    expect(gateway.activeSocketCount()).toBe(1);

    await pairing.revokeDevice(claimed.deviceId);
    expect(closedCode).toBe(4001);
    expect(gateway.activeSocketCount()).toBe(0);

    // Revoked device has its token hashes cleared and is immediately denied on HTTP.
    const afterRevoke = await gateway.handleRequest(new Request('http://127.0.0.1/remote/workspace', { headers }));
    expect(afterRevoke.status).toBe(401);
    expect(((await afterRevoke.json()) as { code: string }).code).toBe('UNPAIRED');
  });
});

describe('Remote runtime controller', () => {
  test('persists under ~/.stasiunai/remote, stays off by default, and reports restart-interrupted turns', async () => {
    const files = new Map<string, string>();
    files.set('/Users/test/.stasiunai/remote/checkpoints.json', JSON.stringify({
      bootId: 'old-boot',
      updatedAt: 100,
      turns: [{
        turnId: 'turn-old',
        conversationId: 'conv-1',
        assistantMessageId: 'msg-1',
        agent: 'claude',
        lastSeq: 4,
        bootId: 'old-boot',
        status: 'running',
        updatedAt: 100,
      }],
    }));

    const fakePlatform = {
      kind: 'bridge',
      fs: {
        home: async () => '/Users/test',
        exists: async (p: string) => files.has(p),
        readText: async (p: string) => {
          const val = files.get(p);
          if (val === undefined) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
          return val;
        },
        writeText: async (p: string, data: string) => { files.set(p, data); },
        mkdirp: async () => {},
      },
      proc: {
        run: async () => ({ stdout: '{}', stderr: '', code: 0, signal: null, truncated: false }),
      },
    } as unknown as Platform;

    let interruptedCount = 0;
    const controller = createRemoteController({
      bootId: 'new-boot',
      defaultHostName: 'Mac Test',
      onInterruptedTurns: (turns) => { interruptedCount = turns.length; },
    });

    await controller.init(fakePlatform);
    expect(controller.getState().enabled).toBe(false);
    expect(controller.switcherHandlers.isVisible()).toBe(false);
    expect(interruptedCount).toBe(1);
    expect(controller.getInterruptedTurns()[0]?.status).toBe('interrupted');

    await controller.settingsHandlers.onSetPin('654321');
    expect(controller.settingsHandlers.hasPin()).toBe(true);
    expect(files.get('/Users/test/.stasiunai/remote/pairing.json')).not.toContain('654321');
  });
});
