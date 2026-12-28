import { describe, expect, test } from 'bun:test';
import { createRemotePairingService } from '../../src/core/remote/pairing.js';
import type { RemoteStorageAdapter } from '../../src/core/remote/types.js';

function memoryStorage(): RemoteStorageAdapter & { raw: () => string | null } {
  let value: string | null = null;
  return {
    read: async () => value,
    write: async (data: string) => { value = data; },
    raw: () => value,
  };
}

describe('Stage 3 pairing QR & 6-digit PIN auth', () => {
  test('one-time expiring QR pairing requires explicit local approval', async () => {
    const storage = memoryStorage();
    const service = createRemotePairingService(storage, { pairingTtlMs: 5_000 });
    await service.load();
    await service.setHostPin('123456');

    // Never stores plaintext PIN.
    expect(storage.raw()).not.toContain('123456');

    // Expired challenge is rejected.
    const expired = service.createPairingChallenge(
      { hostId: 'mac-1', hostName: 'Mac Studio', hostUrl: 'https://mac.tail.ts.net' },
      1_000,
    );
    expect(service.requestPairing(expired.token, 'HP Lama', 7_000)).toMatchObject({
      ok: false,
      status: 410,
      code: 'PAIRING_EXPIRED',
    });

    // Valid challenge requires local approval before granting token.
    const challenge = service.createPairingChallenge(
      { hostId: 'mac-1', hostName: 'Mac Studio', hostUrl: 'https://mac.tail.ts.net' },
      10_000,
    );
    const req = service.requestPairing(challenge.token, 'iPhone Fahrizal', 11_000);
    expect(req.ok).toBe(true);

    // URL alone without approved deviceToken is rejected.
    expect(await service.authorizeRequest({})).toMatchObject({ ok: false, status: 401, code: 'UNPAIRED' });

    const approved = await service.approvePairing(challenge.id, undefined, 12_000);
    expect(approved.device.name).toBe('iPhone Fahrizal');
    expect(approved.deviceToken.length).toBeGreaterThanOrEqual(32);

    // Reuse of the same QR token fails (one-time).
    expect(service.requestPairing(challenge.token, 'HP Lain', 12_500)).toMatchObject({
      ok: false,
      status: 404,
      code: 'PAIRING_NOT_FOUND',
    });
  });

  test('3 wrong PIN attempts lock only that device and persist across host restart', async () => {
    const storage = memoryStorage();
    const terminated: string[][] = [];
    const service = createRemotePairingService(storage, {
      onTerminateConnections: (ids) => terminated.push(ids),
    });
    await service.load();
    await service.setHostPin('654321');

    const chA = service.createPairingChallenge({ hostId: 'mac-1', hostName: 'Mac A', hostUrl: 'https://a.ts.net' });
    const devA = await service.approvePairing(chA.id, 'HP A');
    const chB = service.createPairingChallenge({ hostId: 'mac-1', hostName: 'Mac A', hostUrl: 'https://a.ts.net' });
    const devB = await service.approvePairing(chB.id, 'HP B');

    expect(await service.authenticateWithPin(devA.deviceToken, '000000')).toMatchObject({
      ok: false,
      code: 'INVALID_PIN',
      remainingAttempts: 2,
    });
    expect(await service.authenticateWithPin(devA.deviceToken, '111111')).toMatchObject({
      ok: false,
      code: 'INVALID_PIN',
      remainingAttempts: 1,
    });
    expect(await service.authenticateWithPin(devA.deviceToken, '222222')).toMatchObject({
      ok: false,
      status: 423,
      code: 'DEVICE_LOCKED',
      remainingAttempts: 0,
    });

    // Device B is unaffected.
    const authB = await service.authenticateWithPin(devB.deviceToken, '654321');
    expect(authB.ok).toBe(true);
    expect(await service.authorizeRequest({ deviceToken: devB.deviceToken, sessionToken: authB.sessionToken })).toMatchObject({
      ok: true,
    });

    // Restart host service from persisted storage: lock state must persist.
    const restarted = createRemotePairingService(storage, {
      onTerminateConnections: (ids) => terminated.push(ids),
    });
    await restarted.load();
    expect(await restarted.authenticateWithPin(devA.deviceToken, '654321')).toMatchObject({
      ok: false,
      status: 423,
      code: 'DEVICE_LOCKED',
    });

    // Unlock from local host clears lock.
    expect(await restarted.unlockDevice(devA.device.id)).toBe(true);
    const authA = await restarted.authenticateWithPin(devA.deviceToken, '654321');
    expect(authA.ok).toBe(true);
    expect(restarted.activeDeviceCount()).toBe(2);

    // Disconnect ends session until PIN is entered again.
    await restarted.disconnectDevice(devA.device.id);
    expect(await restarted.authorizeRequest({ deviceToken: devA.deviceToken, sessionToken: authA.sessionToken })).toMatchObject({
      ok: false,
      code: 'SESSION_REQUIRED',
    });
    expect(restarted.activeDeviceCount()).toBe(1);

    // Revoke permanently invalidates pairing and terminates active connection immediately.
    await restarted.revokeDevice(devB.device.id);
    expect(await restarted.authorizeRequest({ deviceToken: devB.deviceToken, sessionToken: authB.sessionToken })).toMatchObject({
      ok: false,
      code: 'UNPAIRED',
    });
    expect(await restarted.authenticateWithPin(devB.deviceToken, '654321')).toMatchObject({
      ok: false,
      code: 'UNPAIRED',
    });
    expect(terminated).toEqual([[devA.device.id], [devB.device.id]]);
    expect(restarted.activeDeviceCount()).toBe(0);

    // A removed device leaves the list and its old token stays useless.
    expect(await restarted.removeDevice(devB.device.id)).toBe(true);
    expect(await restarted.removeDevice(devB.device.id)).toBe(false);
    expect(restarted.listDevices().map(device => device.id)).toEqual([devA.device.id]);
    expect(await restarted.authenticateWithPin(devB.deviceToken, '654321')).toMatchObject({ ok: false, code: 'UNPAIRED' });

    // Local host always allowed.
    expect(await restarted.authorizeRequest({ isLocalHost: true })).toMatchObject({ ok: true });
  });

  test('disconnectAll clears every active session without revoking pairings', async () => {
    const storage = memoryStorage();
    const terminated: string[][] = [];
    const service = createRemotePairingService(storage, {
      onTerminateConnections: (ids) => terminated.push(ids),
    });
    await service.load();
    await service.setHostPin('112233');

    const d1 = await service.approvePairing(
      service.createPairingChallenge({ hostId: 'h', hostName: 'H', hostUrl: 'https://h.ts.net' }).id,
      'Dev 1',
    );
    const d2 = await service.approvePairing(
      service.createPairingChallenge({ hostId: 'h', hostName: 'H', hostUrl: 'https://h.ts.net' }).id,
      'Dev 2',
    );
    await service.authenticateWithPin(d1.deviceToken, '112233');
    await service.authenticateWithPin(d2.deviceToken, '112233');
    expect(service.activeDeviceCount()).toBe(2);

    const disconnected = await service.disconnectAll();
    expect(disconnected).toHaveLength(2);
    expect(terminated[0]).toHaveLength(2);
    expect(service.activeDeviceCount()).toBe(0);

    // Pairing stays valid; re-entering PIN reconnects.
    expect((await service.authenticateWithPin(d1.deviceToken, '112233')).ok).toBe(true);
    expect(service.activeDeviceCount()).toBe(1);
  });
});
