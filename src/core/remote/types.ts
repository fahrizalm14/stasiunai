// Shared types for StasiunAI Remote v1 (kept outside src/platform/contract.ts).

export type HostConnectionStatus = 'local' | 'online' | 'offline';

export interface RemoteHostProfile {
  id: string;
  name: string;
  status: HostConnectionStatus;
  url?: string;
  tailnetHost?: string;
  lastSeenAt?: number;
  isLocal?: boolean;
  /** Number of active unlocked remote sessions on this host. */
  activeDevices?: number;
}

export interface RemoteDeviceRecord {
  id: string;
  name: string;
  pairedAt: number;
  lastSeenAt: number;
  /** True while this device holds an active authenticated session. */
  connected: boolean;
  /** True after 3 failed PIN attempts until unlocked from the local host. */
  locked: boolean;
  failedAttempts: number;
  /** True after access is revoked; requires a new QR pairing. */
  revoked: boolean;
  revokedAt?: number;
}

export interface RemoteSettingsState {
  /** Remote access is ALWAYS disabled by default until explicitly enabled by the user. */
  enabled: boolean;
  /** Start StasiunAI background host on macOS login. Disabled by default. */
  launchAtLogin: boolean;
  /** Keep background host running when the main window is closed. */
  keepAliveOnClose: boolean;
  /** Host display name shown in the computer switcher. */
  hostName: string;
  /** Unique persistent identifier for this Mac host. */
  hostId: string;
  /** Tailscale Funnel HTTPS URL once explicitly configured. */
  funnelUrl: string | null;
  /** True once the user has started using Remote (controls switcher visibility). */
  used: boolean;
  /** Last known remote readiness timestamp (for restoring without re-scanning). */
  lastReadyAt: number | null;
}

export interface TailscaleStatus {
  installed: boolean;
  loggedIn: boolean;
  backendState: string;
  dnsName: string | null;
  funnelEnabled: boolean;
  funnelUrl: string | null;
  binaryPath: string | null;
  error?: string;
}

export interface ActiveTurnCheckpoint {
  turnId: string;
  conversationId: string;
  assistantMessageId: string;
  agent: string;
  lastSeq: number;
  bootId: string;
  status: 'running' | 'interrupted' | 'done' | 'stopped' | 'error';
  updatedAt: number;
  interruptedReason?: string;
}

export interface RemoteStorageAdapter {
  read: () => Promise<string | null>;
  write: (data: string) => Promise<void>;
}

export const DEFAULT_LAUNCH_AGENT_LABEL = 'id.stasiunai.host';
export const MAX_PIN_ATTEMPTS = 3;
export const PIN_LENGTH = 6;
export const DEFAULT_PAIRING_TTL_MS = 5 * 60 * 1000;
