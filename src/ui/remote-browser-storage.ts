// Browser storage helpers for Remote mode:
// - deviceToken (+ deviceId, hostId, hostName) persists in localStorage per origin so refresh only asks for PIN.
// - sessionToken lives in sessionStorage only (cleared on tab close, disconnect, or DEVICE_REVOKED).

export interface StoredRemoteDevice {
  deviceId: string;
  deviceToken: string;
  hostId?: string;
  hostName?: string;
}

export interface StorageLike {
  getItem: (key: string) => string | null;
  setItem: (key: string, value: string) => void;
  removeItem: (key: string) => void;
}

export function deviceStorageKey(origin: string): string {
  return `stasiunai:remote:device:${origin}`;
}

export function sessionStorageKey(origin: string): string {
  return `stasiunai:remote:session:${origin}`;
}

export function createRemoteBrowserStorage(
  origin: string,
  localStore: StorageLike = window.localStorage,
  sessionStore: StorageLike = window.sessionStorage,
) {
  const devKey = deviceStorageKey(origin);
  const sesKey = sessionStorageKey(origin);

  return {
    loadDevice(): StoredRemoteDevice | null {
      try {
        const raw = localStore.getItem(devKey);
        if (!raw) return null;
        const parsed = JSON.parse(raw) as Record<string, unknown>;
        if (typeof parsed.deviceId !== 'string' || typeof parsed.deviceToken !== 'string') return null;
        if (!parsed.deviceId || !parsed.deviceToken) return null;
        return {
          deviceId: parsed.deviceId,
          deviceToken: parsed.deviceToken,
          ...(typeof parsed.hostId === 'string' && parsed.hostId ? { hostId: parsed.hostId } : {}),
          ...(typeof parsed.hostName === 'string' && parsed.hostName ? { hostName: parsed.hostName } : {}),
        };
      } catch {
        return null;
      }
    },

    saveDevice(device: StoredRemoteDevice): void {
      try {
        localStore.setItem(devKey, JSON.stringify({
          deviceId: device.deviceId,
          deviceToken: device.deviceToken,
          ...(device.hostId ? { hostId: device.hostId } : {}),
          ...(device.hostName ? { hostName: device.hostName } : {}),
        }));
      } catch { /* ignore quota or private-mode errors */ }
    },

    clearDevice(): void {
      try { localStore.removeItem(devKey); } catch { /* ignore */ }
      this.clearSession();
    },

    loadSession(): string | null {
      try {
        const token = sessionStore.getItem(sesKey);
        return token && token.trim() ? token : null;
      } catch {
        return null;
      }
    },

    saveSession(token: string): void {
      try { sessionStore.setItem(sesKey, token); } catch { /* ignore */ }
    },

    clearSession(): void {
      try { sessionStore.removeItem(sesKey); } catch { /* ignore */ }
    },

    /** Handle fatal host auth errors cleanly (DEVICE_REVOKED wipes device pairing). */
    handleAuthFailure(code?: string, status?: number): 'revoked' | 'locked' | 'unauthenticated' {
      if (code === 'DEVICE_REVOKED' || status === 403 && code === 'DEVICE_REVOKED') {
        this.clearDevice();
        return 'revoked';
      }
      if (code === 'DEVICE_LOCKED' || status === 423) {
        this.clearSession();
        return 'locked';
      }
      this.clearSession();
      return 'unauthenticated';
    },
  };
}

export function createCommandId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `cmd-${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;
}
