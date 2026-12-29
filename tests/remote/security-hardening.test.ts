import { describe, expect, test } from 'bun:test';
import { createRemotePairingService } from '../../src/core/remote/pairing.js';
import { createRemoteGateway, type RemoteSocket } from '../../src/core/remote/server.js';
import { createMemoryStorage } from '../../src/core/remote/storage.js';
import { redactSecretsForChat } from '../../src/core/remote/tailscale.js';
import { MAX_REMOTE_FILE_BYTES } from '../../src/core/remote/files.js';

function createGatewayFixture(options: { now?: () => number; rateLimits?: { pairRequestPerMin?: number; pinPerMin?: number; wsTicketPerMin?: number } } = {}) {
  const nowFn = options.now ?? Date.now;
  let enabled = true;
  let gateway: ReturnType<typeof createRemoteGateway> | null = null;
  const pairing = createRemotePairingService(createMemoryStorage(), {
    pairingTtlMs: 1_000,
    onTerminateConnections: (ids) => { gateway?.terminateDevices(ids); },
  });
  gateway = createRemoteGateway({
    pairing,
    isEnabled: () => enabled,
    getHostInfo: () => ({ id: 'host-sec', name: 'Mac Keamanan' }),
    getWorkspace: () => ({
      projects: [],
      conversations: [],
      cliStatus: {},
      settings: { defaultAgent: 'claude', defaultCwd: '~', hostName: 'Mac Keamanan' },
    }),
    now: nowFn,
    ...(options.rateLimits ? { rateLimits: options.rateLimits } : {}),
  });
  return {
    pairing,
    gateway,
    setEnabled: (next: boolean) => { enabled = next; },
  };
}

async function pairAndAuth(fixture: ReturnType<typeof createGatewayFixture>, pin = '482913', setPin = true) {
  if (setPin) await fixture.pairing.setHostPin(pin);
  const challenge = fixture.pairing.createPairingChallenge({
    hostId: 'host-sec',
    hostName: 'Mac Keamanan',
    hostUrl: 'http://127.0.0.1:47821',
  });
  const approved = await fixture.pairing.approvePairing(challenge.id, 'iPhone Tes');
  const auth = await fixture.pairing.authenticateWithPin(approved.deviceToken, pin);
  if (!auth.ok || !auth.sessionToken) throw new Error('PIN auth failed in fixture');
  return { challenge, deviceId: approved.device.id, deviceToken: approved.deviceToken, sessionToken: auth.sessionToken };
}

describe('Remote security hardening', () => {
  test('file transfers require a session and are scoped by owner, direction, expiry and size', async () => {
    let now = Date.now();
    const fixture = createGatewayFixture({ now: () => now });
    const first = await pairAndAuth(fixture);
    const second = await pairAndAuth(fixture, '482913', false);
    const id = '0'.repeat(32);
    const bytes = new Uint8Array([0, 1, 255]);
    const route = 'http://127.0.0.1:47821/remote/files';
    const request = (method: string, session?: typeof first, fileId?: string, body?: Uint8Array<ArrayBuffer>) =>
      fixture.gateway.handleRequest(new Request(route, {
        method, body, headers: {
          ...(session ? { 'x-stasiun-device-token': session.deviceToken, 'x-stasiun-session-token': session.sessionToken } : {}),
          ...(fileId ? { 'x-stasiun-file-id': fileId } : {}),
        },
      }));

    expect((await request('POST', undefined, undefined, bytes)).status).toBe(401);
    expect((await request('GET', undefined, id)).status).toBe(401);
    expect(fixture.gateway.publishFile(first.deviceId, id, bytes)).toBe(true);
    expect((await request('GET', second, id)).status).toBe(404);
    expect((await request('GET', first, 'wrong')).status).toBe(404);
    expect(fixture.gateway.takeUpload(first.deviceId, id)).toBeUndefined();
    expect((await request('HEAD', first, id)).status).toBe(405);
    const download = await request('GET', first, id);
    expect(download.status).toBe(200);
    expect(download.headers.get('cache-control')).toBe('no-store');
    expect(download.headers.get('x-content-type-options')).toBe('nosniff');
    expect(new Uint8Array(await download.arrayBuffer())).toEqual(bytes);
    expect((await request('GET', first, id)).status).toBe(404);
    expect(fixture.gateway.publishFile(first.deviceId, id, bytes)).toBe(true);
    now += 300_000;
    expect((await request('GET', first, id)).status).toBe(404);
    expect((await request('POST', first, undefined, new Uint8Array(MAX_REMOTE_FILE_BYTES + 1))).status).toBe(413);

    const uploaded = await request('POST', first, undefined, bytes);
    expect(uploaded.status).toBe(200);
    const uploadId = (await uploaded.json() as { id: string }).id;
    expect(fixture.gateway.takeUpload(second.deviceId, uploadId)).toBeUndefined();
    expect((await request('GET', first, uploadId)).status).toBe(404);
    expect(fixture.gateway.takeUpload(first.deviceId, uploadId)).toEqual(bytes);
    const pending = await request('POST', first, undefined, bytes);
    const pendingId = (await pending.json() as { id: string }).id;
    await fixture.pairing.revokeDevice(first.deviceId);
    expect(fixture.gateway.takeUpload(first.deviceId, pendingId)).toBeUndefined();
    expect((await request('GET', first, id)).status).toBe(401);
  });

  test('sweeps expired pairing challenges so they cannot be requested or approved later', async () => {
    let clock = 1_000_000;
    const { pairing } = createGatewayFixture({ now: () => clock });
    const challenge = pairing.createPairingChallenge({
      hostId: 'host-sec',
      hostName: 'Mac Keamanan',
      hostUrl: 'https://mac.tailnet.ts.net',
    }, clock);

    // Advance past 1_000ms TTL: request reports PAIRING_EXPIRED (410) and sweeps it, so subsequent calls fail cleanly.
    clock += 1_500;
    const req = pairing.requestPairing(challenge.token, 'HP Lama', clock);
    expect(req.ok).toBe(false);
    expect(req.status).toBe(410);
    expect(req.code).toBe('PAIRING_EXPIRED');
    const retry = pairing.requestPairing(challenge.token, 'HP Lama', clock);
    expect(retry.status).toBe(404);
    expect(pairing.getPendingPairing(clock)).toBeNull();
    await expect(pairing.approvePairing(challenge.id, undefined, clock)).rejects.toThrow();
  });

  test('rejects query-string tokens/PIN/tickets and disallowed Origin headers on HTTP and WS', async () => {
    const fixture = createGatewayFixture();
    for (const query of ['token=abc', 'deviceToken=abc', 'sessionToken=abc', 'pairingToken=abc', 'pin=123456', 'ticket=abc']) {
      const res = await fixture.gateway.handleRequest(new Request(`http://127.0.0.1/remote/workspace?${query}`));
      expect(res.status).toBe(400);
      expect(((await res.json()) as { code: string }).code).toBe('TOKEN_IN_URL');
    }

    const badOrigin = await fixture.gateway.handleRequest(new Request('http://127.0.0.1/remote/workspace', {
      headers: { origin: 'https://evil.example.com' },
    }));
    expect(badOrigin.status).toBe(403);
    expect(((await badOrigin.json()) as { code: string }).code).toBe('ORIGIN_DENIED');

    const wsBadOrigin = await fixture.gateway.authorizeWebSocket(new Request('http://127.0.0.1/remote/ws', {
      headers: { origin: 'https://evil.example.com' },
    }));
    expect(wsBadOrigin.ok).toBe(false);
    if (!wsBadOrigin.ok) expect(wsBadOrigin.response.status).toBe(403);

    const wsQuery = await fixture.gateway.authorizeWebSocket(new Request('http://127.0.0.1/remote/ws?token=leak'));
    expect(wsQuery.ok).toBe(false);
    if (!wsQuery.ok) expect(wsQuery.response.status).toBe(400);

    // Loopback and tauri origins pass the origin check (then fail auth with 401).
    for (const origin of ['tauri://localhost', 'http://127.0.0.1:4173', 'http://localhost:5173']) {
      const res = await fixture.gateway.handleRequest(new Request('http://127.0.0.1/remote/workspace', {
        headers: { origin },
      }));
      expect(res.status).toBe(401);
    }
  });

  test('enforces single-use WebSocket tickets via Sec-WebSocket-Protocol and rejects reuse', async () => {
    let clock = 2_000_000;
    const fixture = createGatewayFixture({ now: () => clock });
    const session = await pairAndAuth(fixture);

    const ticketRes = await fixture.gateway.handleRequest(new Request('http://127.0.0.1/remote/ws-ticket', {
      method: 'POST',
      headers: {
        'x-stasiun-device-token': session.deviceToken,
        'x-stasiun-session-token': session.sessionToken,
      },
    }));
    expect(ticketRes.status).toBe(200);
    const { ticket } = await ticketRes.json() as { ticket: string };
    expect(fixture.gateway.ephemeralCounts().wsTickets).toBe(1);

    const protocolHeader = `stasiunai.v1, stasiunai-ticket.${ticket}`;
    const first = await fixture.gateway.authorizeWebSocket(new Request('http://127.0.0.1/remote/ws', {
      headers: { 'sec-websocket-protocol': protocolHeader },
    }));
    expect(first.ok).toBe(true);
    if (first.ok) {
      expect(first.deviceId).toBe(session.deviceId);
      expect(first.protocol).toBe('stasiunai.v1');
    }

    // Reusing the same ticket must fail.
    const second = await fixture.gateway.authorizeWebSocket(new Request('http://127.0.0.1/remote/ws', {
      headers: { 'sec-websocket-protocol': protocolHeader },
    }));
    expect(second.ok).toBe(false);
    if (!second.ok) expect(second.response.status).toBe(401);

    // Expired tickets are rejected.
    const ticketRes2 = await fixture.gateway.handleRequest(new Request('http://127.0.0.1/remote/ws-ticket', {
      method: 'POST',
      headers: {
        'x-stasiun-device-token': session.deviceToken,
        'x-stasiun-session-token': session.sessionToken,
      },
    }));
    const { ticket: ticket2 } = await ticketRes2.json() as { ticket: string };
    clock += 31_000;
    const expired = await fixture.gateway.authorizeWebSocket(new Request('http://127.0.0.1/remote/ws', {
      headers: { 'sec-websocket-protocol': `stasiunai.v1, stasiunai-ticket.${ticket2}` },
    }));
    expect(expired.ok).toBe(false);
    if (!expired.ok) expect(expired.response.status).toBe(401);
  });

  test('applies sliding-window rate limits on pairing request, PIN auth, and ws-ticket', async () => {
    let clock = 3_000_000;
    const fixture = createGatewayFixture({
      now: () => clock,
      rateLimits: { pairRequestPerMin: 2, pinPerMin: 2, wsTicketPerMin: 1 },
    });
    const session = await pairAndAuth(fixture);

    for (let i = 0; i < 2; i += 1) {
      const r = await fixture.gateway.handleRequest(new Request('http://127.0.0.1/remote/pair/request', {
        method: 'POST',
        body: JSON.stringify({ token: 'invalid-token', deviceName: 'HP' }),
      }));
      expect(r.status).not.toBe(429);
    }
    const pairLimited = await fixture.gateway.handleRequest(new Request('http://127.0.0.1/remote/pair/request', {
      method: 'POST',
      body: JSON.stringify({ token: 'invalid-token', deviceName: 'HP' }),
    }));
    expect(pairLimited.status).toBe(429);

    for (let i = 0; i < 2; i += 1) {
      const r = await fixture.gateway.handleRequest(new Request('http://127.0.0.1/remote/auth/pin', {
        method: 'POST',
        body: JSON.stringify({ pin: '000000' }),
      }));
      expect(r.status).toBe(401);
    }
    const pinLimited = await fixture.gateway.handleRequest(new Request('http://127.0.0.1/remote/auth/pin', {
      method: 'POST',
      body: JSON.stringify({ pin: '000000' }),
    }));
    expect(pinLimited.status).toBe(429);

    const t1 = await fixture.gateway.handleRequest(new Request('http://127.0.0.1/remote/ws-ticket', {
      method: 'POST',
      headers: {
        'x-stasiun-device-token': session.deviceToken,
        'x-stasiun-session-token': session.sessionToken,
      },
    }));
    expect(t1.status).toBe(200);
    const t2 = await fixture.gateway.handleRequest(new Request('http://127.0.0.1/remote/ws-ticket', {
      method: 'POST',
      headers: {
        'x-stasiun-device-token': session.deviceToken,
        'x-stasiun-session-token': session.sessionToken,
      },
    }));
    expect(t2.status).toBe(429);

    // After sliding window passes, requests recover.
    clock += 61_000;
    const t3 = await fixture.gateway.handleRequest(new Request('http://127.0.0.1/remote/ws-ticket', {
      method: 'POST',
      headers: {
        'x-stasiun-device-token': session.deviceToken,
        'x-stasiun-session-token': session.sessionToken,
      },
    }));
    expect(t3.status).toBe(200);
  });

  test('expires unclaimed approved pairing tokens after 5 minutes and prunes unauthorized sockets', async () => {
    let clock = 4_000_000;
    const fixture = createGatewayFixture({ now: () => clock });
    const session = await pairAndAuth(fixture);

    fixture.gateway.publishApprovedPairing('ch-exp', 'tok-1234567890abcdef', session.deviceId, session.deviceToken);
    expect(fixture.gateway.ephemeralCounts().approvedTokens).toBe(1);
    clock += 5 * 60_000 + 1;
    const lateClaim = await fixture.gateway.handleRequest(new Request('http://127.0.0.1/remote/pair/claim?challengeId=ch-exp', {
      headers: { 'x-stasiun-pairing-token': 'tok-1234567890abcdef' },
    }));
    expect(lateClaim.status).toBe(202);
    expect(fixture.gateway.ephemeralCounts().approvedTokens).toBe(0);

    let closedCode: number | undefined;
    const mockSocket: RemoteSocket = {
      send: () => {},
      close: (code) => { closedCode = code; },
    };
    fixture.gateway.trackSocket(session.deviceId, mockSocket);
    expect(fixture.gateway.activeSocketCount()).toBe(1);

    await fixture.pairing.disconnectDevice(session.deviceId);
    fixture.gateway.pruneUnauthorizedSockets();
    expect(closedCode).toBe(4001);
    expect(fixture.gateway.activeSocketCount()).toBe(0);
  });

  test('redactSecretsForChat preserves host labels and Indonesian question marks while stripping secrets', () => {
    const sample = [
      'Apakah mac-202612 aktif?',
      'apikey=mySuperSecret123',
      'api_key:anotherSecret456',
      'sk-1234567890abcdef1234',
      'tskey-auth-abcdef1234567890',
      'ghp_1234567890abcdefghij',
      'PIN 482913',
      'https://mac.tailnet.ts.net/path?token=leak',
    ].join(' ');
    const redacted = redactSecretsForChat(sample);
    expect(redacted).toContain('Apakah mac-202612 aktif?');
    expect(redacted).not.toContain('mySuperSecret123');
    expect(redacted).not.toContain('anotherSecret456');
    expect(redacted).not.toContain('sk-1234567890abcdef1234');
    expect(redacted).not.toContain('tskey-auth-abcdef1234567890');
    expect(redacted).not.toContain('ghp_1234567890abcdefghij');
    expect(redacted).not.toContain('482913');
    expect(redacted).not.toContain('token=leak');
    expect(redacted).toContain('https://mac.tailnet.ts.net/path?[QUERY-DISENSOR]');
  });
});
