import { describe, expect, test } from 'bun:test';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hashPin, randomToken, sha256Hex } from '../../src/core/remote/crypto.js';

async function getFreePort(): Promise<number> {
  const srv = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('ok') });
  const port = srv.port ?? 0;
  await srv.stop(true);
  return port;
}

async function waitFor(check: () => Promise<boolean> | boolean, timeoutMs = 4000): Promise<void> {
  const start = Date.now();
  while (!(await check())) {
    if (Date.now() - start > timeoutMs) throw new Error('Timed out waiting for remote-host condition');
    await new Promise(resolve => setTimeout(resolve, 40));
  }
}

describe('dev/remote-host.ts loopback subprocess', () => {
  test('enforces default-off, reloads settings/pairing/events, enqueues commands, and terminates WS on disable/revoke', async () => {
    const tempHome = await mkdtemp(join(tmpdir(), 'stasiunai-remote-host-'));
    const remoteDir = join(tempHome, '.stasiunai', 'remote');
    await mkdir(remoteDir, { recursive: true });
    const port = await getFreePort();
    const baseUrl = `http://127.0.0.1:${port}`;
    const wsUrl = `ws://127.0.0.1:${port}/remote/ws`;

    const proc = Bun.spawn(['bun', 'dev/remote-host.ts', String(port)], {
      cwd: process.cwd(),
      env: { ...process.env, HOME: tempHome },
      stdout: 'pipe',
      stderr: 'pipe',
    });

    try {
      await waitFor(async () => {
        try {
          const res = await fetch(`${baseUrl}/remote/health`);
          return res.status === 200;
        } catch {
          return false;
        }
      });

      const health = await (await fetch(`${baseUrl}/remote/health`)).json() as { enabled: boolean; requiresPairing: boolean };
      expect(health.enabled).toBe(false);
      expect(health.requiresPairing).toBe(true);

      const disabledWs = await fetch(`${baseUrl}/remote/workspace`);
      expect(disabledWs.status).toBe(503);

      // Enable Remote via settings.json and seed one paired device via pairing.json.
      const deviceToken = randomToken(32);
      const deviceTokenHash = await sha256Hex(deviceToken);
      const pinSalt = randomToken(16);
      const pinHash = await hashPin('482913', pinSalt);

      await writeFile(join(remoteDir, 'settings.json'), JSON.stringify({
        enabled: true,
        launchAtLogin: false,
        keepAliveOnClose: true,
        hostName: 'Mac Subproses',
        hostId: 'host-sub',
        funnelUrl: null,
        used: true,
        lastReadyAt: Date.now(),
      }, null, 2));

      await writeFile(join(remoteDir, 'pairing.json'), JSON.stringify({
        pinSalt,
        pinHash,
        devices: [{
          id: 'dev-sub-1',
          name: 'HP Subproses',
          pairedAt: Date.now(),
          lastSeenAt: Date.now(),
          connected: false,
          locked: false,
          failedAttempts: 0,
          revoked: false,
          deviceTokenHash,
          sessionTokenHash: null,
        }],
        updatedAt: Date.now(),
      }, null, 2));

      await waitFor(async () => {
        const res = await fetch(`${baseUrl}/remote/workspace`);
        return res.status === 401;
      });

      // Authenticate with PIN and fetch workspace snapshot.
      const authRes = await fetch(`${baseUrl}/remote/auth/pin`, {
        method: 'POST',
        headers: { 'x-stasiun-device-token': deviceToken, 'content-type': 'application/json' },
        body: JSON.stringify({ pin: '482913' }),
      });
      expect(authRes.status).toBe(200);
      const { sessionToken } = await authRes.json() as { sessionToken: string };
      const authHeaders = {
        'x-stasiun-device-token': deviceToken,
        'x-stasiun-session-token': sessionToken,
      };

      // Post a command and verify it lands in commands.json.
      const cmdRes = await fetch(`${baseUrl}/remote/command`, {
        method: 'POST',
        headers: { ...authHeaders, 'content-type': 'application/json' },
        body: JSON.stringify({ type: 'stop_turn', payload: { conversationId: 'conv-1' } }),
      });
      expect(cmdRes.status).toBe(200);
      const queuedRaw = await readFile(join(remoteDir, 'commands.json'), 'utf8');
      const queued = JSON.parse(queuedRaw) as Array<{ deviceId: string; command: { type: string } }>;
      expect(queued).toHaveLength(1);
      expect(queued[0]?.deviceId).toBe('dev-sub-1');
      expect(queued[0]?.command.type).toBe('stop_turn');

      // Open WS using a single-use ticket.
      const ticketRes = await fetch(`${baseUrl}/remote/ws-ticket`, { method: 'POST', headers: authHeaders });
      expect(ticketRes.status).toBe(200);
      const { ticket } = await ticketRes.json() as { ticket: string };

      const received: string[] = [];
      const close1: { code: number | null } = { code: null };
      const ws = new WebSocket(wsUrl, ['stasiunai.v1', `stasiunai-ticket.${ticket}`]);
      await new Promise<void>((resolve, reject) => {
        ws.onopen = () => resolve();
        ws.onerror = (err) => reject(err);
      });
      ws.onmessage = (event) => { received.push(String(event.data)); };
      ws.onclose = (event) => { close1.code = event.code; };

      // Write events.json and confirm both WS broadcast and GET /remote/events replay.
      await writeFile(join(remoteDir, 'events.json'), JSON.stringify([
        { turnId: 'turn-sub', seq: 0, eventId: 'ev-0' },
        { turnId: 'turn-sub', seq: 1, eventId: 'ev-1' },
      ]));

      await waitFor(() => received.length >= 2);
      expect(JSON.parse(received[0] ?? '{}')).toMatchObject({ turnId: 'turn-sub', seq: 0 });
      const replayRes = await fetch(`${baseUrl}/remote/events?turnId=turn-sub&fromSeq=1`, { headers: authHeaders });
      const replay = await replayRes.json() as { events: Array<{ seq: number }> };
      expect(replay.events.map(e => e.seq)).toEqual([1]);

      // Flip enabled: false in settings.json -> active WS must terminate immediately on next sync tick.
      await writeFile(join(remoteDir, 'settings.json'), JSON.stringify({
        enabled: false,
        launchAtLogin: false,
        keepAliveOnClose: true,
        hostName: 'Mac Subproses',
        hostId: 'host-sub',
        funnelUrl: null,
        used: true,
        lastReadyAt: Date.now(),
      }, null, 2));

      await waitFor(() => close1.code === 4001);
      expect(close1.code).toBe(4001);

      // Re-enable and confirm revoking the device in pairing.json also kills an active WS.
      await writeFile(join(remoteDir, 'settings.json'), JSON.stringify({
        enabled: true,
        launchAtLogin: false,
        keepAliveOnClose: true,
        hostName: 'Mac Subproses',
        hostId: 'host-sub',
        funnelUrl: null,
        used: true,
        lastReadyAt: Date.now(),
      }, null, 2));
      await waitFor(async () => (await fetch(`${baseUrl}/remote/workspace`, { headers: authHeaders })).status === 200);

      const ticketRes2 = await fetch(`${baseUrl}/remote/ws-ticket`, { method: 'POST', headers: authHeaders });
      const { ticket: ticket2 } = await ticketRes2.json() as { ticket: string };
      const close2: { code: number | null } = { code: null };
      const ws2 = new WebSocket(wsUrl, ['stasiunai.v1', `stasiunai-ticket.${ticket2}`]);
      await new Promise<void>((resolve, reject) => {
        ws2.onopen = () => resolve();
        ws2.onerror = (err) => reject(err);
      });
      ws2.onclose = (event) => { close2.code = event.code; };

      const pairingNow = JSON.parse(await readFile(join(remoteDir, 'pairing.json'), 'utf8')) as {
        devices: Array<{ revoked: boolean; connected: boolean; sessionTokenHash: string | null }>;
      };
      pairingNow.devices[0]!.revoked = true;
      pairingNow.devices[0]!.connected = false;
      pairingNow.devices[0]!.sessionTokenHash = null;
      await writeFile(join(remoteDir, 'pairing.json'), JSON.stringify(pairingNow, null, 2));

      await waitFor(() => close2.code === 4001);
      expect(close2.code).toBe(4001);
    } finally {
      proc.kill('SIGTERM');
      await proc.exited;
      await rm(tempHome, { recursive: true, force: true });
    }
  });
});
