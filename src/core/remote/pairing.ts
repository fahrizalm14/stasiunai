// Stage 3: one-time expiring QR pairing with local approval, shared 6-digit PIN, and per-device lockout.
import {
  DEFAULT_PAIRING_TTL_MS,
  MAX_PIN_ATTEMPTS,
  type RemoteDeviceRecord,
  type RemoteStorageAdapter,
} from './types.js';
import { hashPin, isValidPin, randomToken, sha256Hex, timingSafeEqual, verifyPinHash } from './crypto.js';

interface StoredDevice extends RemoteDeviceRecord {
  deviceTokenHash: string | null;
  sessionTokenHash: string | null;
}

interface PersistedPairingState {
  pinSalt: string | null;
  pinHash: string | null;
  devices: StoredDevice[];
  updatedAt: number;
}

export interface PairingChallenge {
  id: string;
  hostId: string;
  hostName: string;
  hostUrl: string;
  expiresAt: number;
  qrPayload: string;
  /** Secret pairing token embedded only inside the one-time QR payload. */
  token: string;
  pendingDeviceName: string | null;
  consumed: boolean;
}

export type AuthFailureCode =
  | 'UNPAIRED'
  | 'PIN_NOT_SET'
  | 'INVALID_PIN'
  | 'DEVICE_LOCKED'
  | 'DEVICE_REVOKED'
  | 'SESSION_REQUIRED'
  | 'PAIRING_EXPIRED'
  | 'PAIRING_USED'
  | 'PAIRING_NOT_FOUND';

export interface AuthResult {
  ok: boolean;
  status: 200 | 401 | 403 | 410 | 423 | 400 | 404;
  code?: AuthFailureCode;
  message?: string;
  deviceId?: string;
  sessionToken?: string;
  remainingAttempts?: number;
}

export interface ApprovedPairingResult {
  device: RemoteDeviceRecord;
  /** Returned exactly once upon local approval; host stores only its SHA-256 hash. */
  deviceToken: string;
}

export interface PairingServiceOptions {
  pairingTtlMs?: number;
  /** Invoked when a device is disconnected or revoked so active HTTP/WS sockets terminate immediately. */
  onTerminateConnections?: (deviceIds: string[]) => void;
}

function toPublicDevice(record: StoredDevice): RemoteDeviceRecord {
  const { deviceTokenHash: _dt, sessionTokenHash: _st, ...publicRecord } = record;
  return { ...publicRecord };
}

function emptyState(): PersistedPairingState {
  return { pinSalt: null, pinHash: null, devices: [], updatedAt: Date.now() };
}

function parsePersisted(raw: string | null): PersistedPairingState {
  if (!raw) return emptyState();
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return emptyState();
    const obj = parsed as Partial<PersistedPairingState>;
    const devices: StoredDevice[] = Array.isArray(obj.devices)
      ? obj.devices.filter((d): d is StoredDevice =>
        typeof d === 'object' && d !== null && typeof d.id === 'string' && typeof d.name === 'string',
      ).map(d => ({
        id: d.id,
        name: d.name,
        pairedAt: typeof d.pairedAt === 'number' ? d.pairedAt : 0,
        lastSeenAt: typeof d.lastSeenAt === 'number' ? d.lastSeenAt : 0,
        connected: Boolean(d.connected),
        locked: Boolean(d.locked),
        failedAttempts: typeof d.failedAttempts === 'number' && d.failedAttempts >= 0 ? d.failedAttempts : 0,
        revoked: Boolean(d.revoked),
        ...(typeof d.revokedAt === 'number' ? { revokedAt: d.revokedAt } : {}),
        deviceTokenHash: typeof d.deviceTokenHash === 'string' ? d.deviceTokenHash : null,
        sessionTokenHash: typeof d.sessionTokenHash === 'string' ? d.sessionTokenHash : null,
      }))
      : [];
    return {
      pinSalt: typeof obj.pinSalt === 'string' ? obj.pinSalt : null,
      pinHash: typeof obj.pinHash === 'string' ? obj.pinHash : null,
      devices,
      updatedAt: typeof obj.updatedAt === 'number' ? obj.updatedAt : Date.now(),
    };
  } catch {
    return emptyState();
  }
}

export function createRemotePairingService(storage: RemoteStorageAdapter, options: PairingServiceOptions = {}) {
  const ttlMs = options.pairingTtlMs ?? DEFAULT_PAIRING_TTL_MS;
  let state: PersistedPairingState = emptyState();
  const challenges = new Map<string, PairingChallenge>();

  async function persist(): Promise<void> {
    state.updatedAt = Date.now();
    await storage.write(JSON.stringify(state, null, 2));
  }

  function findById(deviceId: string): StoredDevice | undefined {
    return state.devices.find(item => item.id === deviceId);
  }

  async function findByDeviceToken(deviceToken: string | undefined): Promise<StoredDevice | undefined> {
    if (!deviceToken || deviceToken.length < 16) return undefined;
    const hash = await sha256Hex(deviceToken);
    return state.devices.find(item => item.deviceTokenHash !== null && timingSafeEqual(item.deviceTokenHash, hash));
  }

  function sweepExpiredChallenges(now = Date.now()): void {
    for (const [id, challenge] of challenges) {
      if (challenge.consumed || now > challenge.expiresAt) {
        challenges.delete(id);
      }
    }
  }

  return {
    async load(): Promise<void> {
      state = parsePersisted(await storage.read());
    },

    hasPin(): boolean {
      return Boolean(state.pinSalt && state.pinHash);
    },

    /** Configure the shared 6-digit PIN for this host. Only a salted PBKDF2 hash is stored. */
    async setHostPin(pin: string): Promise<void> {
      if (!isValidPin(pin)) {
        throw new Error('PIN harus terdiri dari tepat 6 digit angka.');
      }
      const salt = randomToken(16);
      const hash = await hashPin(pin, salt);
      state.pinSalt = salt;
      state.pinHash = hash;
      await persist();
    },

    /** Create a one-time expiring pairing QR challenge. Requires local approval before access is granted. */
    createPairingChallenge(host: { hostId: string; hostName: string; hostUrl: string }, now = Date.now()): PairingChallenge {
      sweepExpiredChallenges(now);
      const id = randomToken(8);
      const token = randomToken(24);
      const expiresAt = now + ttlMs;
      const qrPayload = JSON.stringify({
        v: 1,
        hostId: host.hostId,
        hostName: host.hostName,
        url: host.hostUrl,
        challengeId: id,
        token,
        expiresAt,
      });
      const challenge: PairingChallenge = {
        id,
        hostId: host.hostId,
        hostName: host.hostName,
        hostUrl: host.hostUrl,
        expiresAt,
        qrPayload,
        token,
        pendingDeviceName: null,
        consumed: false,
      };
      challenges.set(id, challenge);
      return { ...challenge };
    },

    /** Called when a remote device scans the QR code and asks the local host for approval. */
    requestPairing(token: string, deviceName: string, now = Date.now()): AuthResult & { challengeId?: string } {
      const cleanName = deviceName.trim().slice(0, 80) || 'Perangkat Remote';
      const challenge = Array.from(challenges.values()).find(item => timingSafeEqual(item.token, token));
      if (!challenge) {
        sweepExpiredChallenges(now);
        return { ok: false, status: 404, code: 'PAIRING_NOT_FOUND', message: 'Kode pairing tidak ditemukan.' };
      }
      if (challenge.consumed) {
        sweepExpiredChallenges(now);
        return { ok: false, status: 410, code: 'PAIRING_USED', message: 'Kode pairing sudah digunakan.' };
      }
      if (now > challenge.expiresAt) {
        challenges.delete(challenge.id);
        sweepExpiredChallenges(now);
        return { ok: false, status: 410, code: 'PAIRING_EXPIRED', message: 'Kode pairing sudah kedaluwarsa.' };
      }
      sweepExpiredChallenges(now);
      challenge.pendingDeviceName = cleanName;
      return { ok: true, status: 200, challengeId: challenge.id };
    },

    /** Return the newest pending pairing request waiting for explicit local approval. */
    getPendingPairing(now = Date.now()): { challengeId: string; deviceName: string; expiresAt: number } | null {
      sweepExpiredChallenges(now);
      for (const challenge of challenges.values()) {
        if (!challenge.consumed && now <= challenge.expiresAt && challenge.pendingDeviceName) {
          return {
            challengeId: challenge.id,
            deviceName: challenge.pendingDeviceName,
            expiresAt: challenge.expiresAt,
          };
        }
      }
      return null;
    },

    /** Explicitly reject and discard a pending pairing challenge on the local host. */
    rejectPairing(challengeId: string): boolean {
      const challenge = challenges.get(challengeId);
      if (!challenge) return false;
      challenge.consumed = true;
      challenges.delete(challengeId);
      return true;
    },

    /** Explicit local-host approval: consumes the one-time QR challenge and registers the device. */
    async approvePairing(challengeId: string, deviceNameOverride?: string, now = Date.now()): Promise<ApprovedPairingResult> {
      sweepExpiredChallenges(now);
      const challenge = challenges.get(challengeId);
      if (!challenge) throw new Error('Permintaan pairing tidak ditemukan.');
      if (challenge.consumed) throw new Error('Kode pairing sudah digunakan.');
      if (now > challenge.expiresAt) throw new Error('Kode pairing sudah kedaluwarsa.');
      challenge.consumed = true;
      challenges.delete(challengeId);

      const deviceToken = randomToken(32);
      const deviceTokenHash = await sha256Hex(deviceToken);
      const device: StoredDevice = {
        id: randomToken(8),
        name: (deviceNameOverride ?? challenge.pendingDeviceName ?? 'Perangkat Remote').trim().slice(0, 80),
        pairedAt: now,
        lastSeenAt: now,
        connected: false,
        locked: false,
        failedAttempts: 0,
        revoked: false,
        deviceTokenHash,
        sessionTokenHash: null,
      };
      state.devices.push(device);
      await persist();
      return { device: toPublicDevice(device), deviceToken };
    },

    /** Verify the host's 6-digit PIN for a paired device. Locks only that device after 3 failures. */
    async authenticateWithPin(deviceToken: string | undefined, pin: string, now = Date.now()): Promise<AuthResult> {
      const device = await findByDeviceToken(deviceToken);
      if (!device || device.revoked) {
        return {
          ok: false,
          status: 401,
          code: device?.revoked ? 'DEVICE_REVOKED' : 'UNPAIRED',
          message: 'Perangkat belum dipasangkan atau akses telah dicabut.',
        };
      }
      if (device.locked) {
        return {
          ok: false,
          status: 423,
          code: 'DEVICE_LOCKED',
          deviceId: device.id,
          remainingAttempts: 0,
          message: 'Perangkat terkunci karena 3 kali salah PIN. Buka kunci dari host lokal.',
        };
      }
      if (!state.pinSalt || !state.pinHash) {
        return {
          ok: false,
          status: 403,
          code: 'PIN_NOT_SET',
          deviceId: device.id,
          message: 'PIN host belum diatur di Pengaturan → Remote.',
        };
      }
      const valid = await verifyPinHash(pin, state.pinSalt, state.pinHash);
      if (!valid) {
        device.failedAttempts += 1;
        device.connected = false;
        device.sessionTokenHash = null;
        device.lastSeenAt = now;
        if (device.failedAttempts >= MAX_PIN_ATTEMPTS) {
          device.locked = true;
          await persist();
          return {
            ok: false,
            status: 423,
            code: 'DEVICE_LOCKED',
            deviceId: device.id,
            remainingAttempts: 0,
            message: 'PIN salah 3 kali. Perangkat ini dikunci sampai dibuka dari host lokal.',
          };
        }
        await persist();
        const remaining = MAX_PIN_ATTEMPTS - device.failedAttempts;
        return {
          ok: false,
          status: 403,
          code: 'INVALID_PIN',
          deviceId: device.id,
          remainingAttempts: remaining,
          message: `PIN salah. Sisa percobaan: ${remaining}.`,
        };
      }

      const sessionToken = randomToken(32);
      device.failedAttempts = 0;
      device.locked = false;
      device.connected = true;
      device.lastSeenAt = now;
      device.sessionTokenHash = await sha256Hex(sessionToken);
      await persist();
      return { ok: true, status: 200, deviceId: device.id, sessionToken };
    },

    /** Enforce host authorization on every HTTP/WS operation. URL alone never grants access or PIN attempts. */
    async authorizeRequest(auth: { deviceToken?: string; sessionToken?: string; isLocalHost?: boolean }): Promise<AuthResult> {
      if (auth.isLocalHost) return { ok: true, status: 200 };
      const device = await findByDeviceToken(auth.deviceToken);
      if (!device) {
        return { ok: false, status: 401, code: 'UNPAIRED', message: 'Pairing perangkat diperlukan.' };
      }
      if (device.revoked) {
        return { ok: false, status: 403, code: 'DEVICE_REVOKED', deviceId: device.id, message: 'Akses perangkat telah dicabut.' };
      }
      if (device.locked) {
        return { ok: false, status: 423, code: 'DEVICE_LOCKED', deviceId: device.id, message: 'Perangkat terkunci.' };
      }
      if (!device.connected || !device.sessionTokenHash || !auth.sessionToken) {
        return { ok: false, status: 401, code: 'SESSION_REQUIRED', deviceId: device.id, message: 'Masukkan PIN untuk membuka sesi.' };
      }
      const presentedHash = await sha256Hex(auth.sessionToken);
      if (!timingSafeEqual(device.sessionTokenHash, presentedHash)) {
        return { ok: false, status: 401, code: 'SESSION_REQUIRED', deviceId: device.id, message: 'Sesi tidak valid.' };
      }
      return { ok: true, status: 200, deviceId: device.id };
    },

    /** Disconnect one device until PIN is entered again. Running agent work continues untouched. */
    async disconnectDevice(deviceId: string): Promise<boolean> {
      const device = findById(deviceId);
      if (!device) return false;
      device.connected = false;
      device.sessionTokenHash = null;
      await persist();
      options.onTerminateConnections?.([deviceId]);
      return true;
    },

    /** Disconnect all remote devices until PIN is entered again. Running agent work continues untouched. */
    async disconnectAll(): Promise<string[]> {
      const ids: string[] = [];
      for (const device of state.devices) {
        if (device.connected || device.sessionTokenHash) {
          device.connected = false;
          device.sessionTokenHash = null;
          ids.push(device.id);
        }
      }
      await persist();
      if (ids.length) options.onTerminateConnections?.(ids);
      return ids;
    },

    /** Permanently revoke a device so re-pairing is required and immediately kill its active connections. */
    async revokeDevice(deviceId: string, now = Date.now()): Promise<boolean> {
      const device = findById(deviceId);
      if (!device) return false;
      device.revoked = true;
      device.revokedAt = now;
      device.connected = false;
      device.deviceTokenHash = null;
      device.sessionTokenHash = null;
      await persist();
      options.onTerminateConnections?.([deviceId]);
      return true;
    },

    /** Drop the device record; its token stops matching, so it must pair again. */
    async removeDevice(deviceId: string): Promise<boolean> {
      const index = state.devices.findIndex(device => device.id === deviceId);
      if (index < 0) return false;
      state.devices.splice(index, 1);
      await persist();
      options.onTerminateConnections?.([deviceId]);
      return true;
    },

    /** Local-host-only unlock after 3 failed PIN attempts. */
    async unlockDevice(deviceId: string): Promise<boolean> {
      const device = findById(deviceId);
      if (!device || device.revoked) return false;
      device.locked = false;
      device.failedAttempts = 0;
      await persist();
      return true;
    },

    listDevices(): RemoteDeviceRecord[] {
      return state.devices.map(toPublicDevice);
    },

    activeDeviceCount(): number {
      return state.devices.filter(device => device.connected && !device.locked && !device.revoked).length;
    },
  };
}
