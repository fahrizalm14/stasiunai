// Stage 4: persistent Remote settings state (disabled by default, restores without re-scanning).
import { randomToken } from './crypto.js';
import type { RemoteSettingsState, RemoteStorageAdapter, TailscaleStatus } from './types.js';

export interface RemoteSettingsOptions {
  defaultHostName?: string;
  /** Called when Remote is turned off so internet access closes while local access stays alive. */
  onCloseInternetAccess?: () => void | Promise<void>;
  /** Called when Remote is restored or turned on once the service is ready. */
  onInternetReady?: (state: RemoteSettingsState) => void | Promise<void>;
}

export function createDefaultRemoteSettings(defaultHostName = 'Mac Lokal'): RemoteSettingsState {
  return {
    enabled: false,
    launchAtLogin: false,
    keepAliveOnClose: true,
    hostName: defaultHostName.trim() || 'Mac Lokal',
    hostId: `host-${randomToken(8)}`,
    funnelUrl: null,
    used: false,
    lastReadyAt: null,
  };
}

function parseSettings(raw: string | null, fallback: RemoteSettingsState): RemoteSettingsState {
  if (!raw) return fallback;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return fallback;
    const obj = parsed as Partial<RemoteSettingsState>;
    const funnelUrl = typeof obj.funnelUrl === 'string' && obj.funnelUrl.startsWith('https://')
      ? obj.funnelUrl
      : null;
    return {
      enabled: obj.enabled === true,
      launchAtLogin: obj.launchAtLogin === true,
      keepAliveOnClose: obj.keepAliveOnClose !== false,
      hostName: typeof obj.hostName === 'string' && obj.hostName.trim() ? obj.hostName.trim().slice(0, 80) : fallback.hostName,
      hostId: typeof obj.hostId === 'string' && obj.hostId.trim() ? obj.hostId.trim() : fallback.hostId,
      funnelUrl,
      used: obj.used === true,
      lastReadyAt: typeof obj.lastReadyAt === 'number' ? obj.lastReadyAt : null,
    };
  } catch {
    return fallback;
  }
}

export function createRemoteSettingsStore(storage: RemoteStorageAdapter, options: RemoteSettingsOptions = {}) {
  let state: RemoteSettingsState = createDefaultRemoteSettings(options.defaultHostName);

  async function persist(): Promise<void> {
    await storage.write(JSON.stringify(state, null, 2));
  }

  return {
    async load(): Promise<RemoteSettingsState> {
      const defaults = createDefaultRemoteSettings(options.defaultHostName);
      state = parseSettings(await storage.read(), defaults);
      return { ...state };
    },

    get(): RemoteSettingsState {
      return { ...state };
    },

    /** Update host display name or background flags without enabling Remote unexpectedly. */
    async update(patch: Partial<Pick<RemoteSettingsState, 'hostName' | 'launchAtLogin' | 'keepAliveOnClose'>>): Promise<RemoteSettingsState> {
      if (patch.hostName !== undefined) {
        state.hostName = patch.hostName.trim().slice(0, 80) || state.hostName;
      }
      if (patch.launchAtLogin !== undefined) {
        state.launchAtLogin = patch.launchAtLogin === true;
      }
      if (patch.keepAliveOnClose !== undefined) {
        state.keepAliveOnClose = patch.keepAliveOnClose === true;
      }
      await persist();
      return { ...state };
    },

    /**
     * Enable or disable Remote access.
     * Turning Remote off closes internet exposure immediately while preserving local access.
     */
    async setEnabled(enabled: boolean): Promise<{ state: RemoteSettingsState; localAccessPreserved: true }> {
      state.enabled = enabled;
      if (enabled) {
        state.used = true;
      } else {
        await options.onCloseInternetAccess?.();
      }
      await persist();
      return { state: { ...state }, localAccessPreserved: true };
    },

    /**
     * Restore remote readiness after macOS login / service restart without requiring a new QR scan.
     */
    async restoreWhenReady(tailscale: TailscaleStatus, now = Date.now()): Promise<{ restored: boolean; state: RemoteSettingsState }> {
      if (!state.enabled || !tailscale.installed || !tailscale.loggedIn || !tailscale.funnelEnabled) {
        return { restored: false, state: { ...state } };
      }
      state.funnelUrl = tailscale.funnelUrl;
      state.lastReadyAt = now;
      state.used = true;
      await persist();
      await options.onInternetReady?.({ ...state });
      return { restored: true, state: { ...state } };
    },
  };
}
