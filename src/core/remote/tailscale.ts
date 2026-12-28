// Stage 4: Tailscale status parsing, safe absolute command builders, and secret-free Side chat prompts.
import type { TailscaleStatus } from './types.js';

export const TAILSCALE_FUNNEL_DOCS_URL = 'https://tailscale.com/docs/features/tailscale-funnel';
export const DEFAULT_TAILSCALE_PATHS = [
  '/opt/homebrew/bin/tailscale',
  '/usr/local/bin/tailscale',
  '/Applications/Tailscale.app/Contents/MacOS/Tailscale',
] as const;

export interface SafeCommandSpec {
  command: string;
  args: string[];
  env: Record<string, string>;
}

/**
 * The macOS app binary doubles as GUI and CLI. Apps opened from Finder have no
 * terminal variables, so without this it tries to start the GUI and prints no JSON.
 */
const TAILSCALE_CLI_ENV = { TAILSCALE_BE_CLI: '1' };

function assertAbsoluteBinary(binaryPath: string): string {
  if (!binaryPath || !binaryPath.startsWith('/') || binaryPath.includes('\0') || binaryPath.includes('\n')) {
    throw new Error('Path biner Tailscale harus absolut.');
  }
  return binaryPath;
}

/** Build a shell-free command to inspect Tailscale installation and login state. */
export function tailscaleStatusCommand(binaryPath: string): SafeCommandSpec {
  return { command: assertAbsoluteBinary(binaryPath), args: ['status', '--json'], env: { ...TAILSCALE_CLI_ENV } };
}

/** Build a shell-free command to inspect Tailscale Funnel status. */
export function tailscaleFunnelStatusCommand(binaryPath: string): SafeCommandSpec {
  return { command: assertAbsoluteBinary(binaryPath), args: ['funnel', 'status', '--json'], env: { ...TAILSCALE_CLI_ENV } };
}

/** Manual command text shown to the user (never executed automatically without review). */
export function tailscaleFunnelGuideCommand(localPort: number): string {
  if (!Number.isInteger(localPort) || localPort < 1 || localPort > 65535) {
    throw new Error('Port lokal tidak valid.');
  }
  return `tailscale funnel --bg ${localPort}`;
}

function sanitizeHttpsUrl(raw: unknown): string | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== 'https:') return null;
    // Strip query strings and fragments so tokens can never ride inside a display URL.
    parsed.search = '';
    parsed.hash = '';
    return parsed.toString().replace(/\/+$/, '');
  } catch {
    return null;
  }
}

/** Parse untrusted `tailscale status --json` output into a typed status object. */
export function parseTailscaleStatusJson(rawStdout: string, binaryPath: string | null = null): TailscaleStatus {
  const base: TailscaleStatus = {
    installed: Boolean(binaryPath),
    loggedIn: false,
    backendState: 'Unknown',
    dnsName: null,
    funnelEnabled: false,
    funnelUrl: null,
    binaryPath,
  };
  try {
    const data: unknown = JSON.parse(rawStdout);
    if (typeof data !== 'object' || data === null || Array.isArray(data)) {
      return { ...base, error: 'Keluaran status Tailscale tidak valid.' };
    }
    const obj = data as { BackendState?: unknown; Self?: { DNSName?: unknown } };
    const backendState = typeof obj.BackendState === 'string' ? obj.BackendState : 'Unknown';
    const rawDns = typeof obj.Self?.DNSName === 'string' ? obj.Self.DNSName.replace(/\.+$/, '') : '';
    const dnsName = rawDns && /^[a-zA-Z0-9.-]+$/.test(rawDns) ? rawDns : null;
    const loggedIn = backendState === 'Running';
    return {
      ...base,
      installed: true,
      backendState,
      loggedIn,
      dnsName,
    };
  } catch {
    return { ...base, error: 'Gagal membaca status Tailscale.' };
  }
}

/** Parse untrusted `tailscale funnel status --json` output and extract Funnel HTTPS URL if enabled. */
export function parseTailscaleFunnelJson(rawStdout: string, current: TailscaleStatus): TailscaleStatus {
  try {
    const data: unknown = JSON.parse(rawStdout);
    if (typeof data !== 'object' || data === null || Array.isArray(data)) {
      return current;
    }
    const obj = data as { AllowFunnel?: Record<string, unknown>; Web?: Record<string, unknown> };
    let funnelUrl: string | null = null;
    let funnelEnabled = false;
    if (obj.AllowFunnel && typeof obj.AllowFunnel === 'object') {
      for (const [hostPort, allowed] of Object.entries(obj.AllowFunnel)) {
        if (allowed === true) {
          funnelEnabled = true;
          const host = hostPort.replace(/:\d+$/, '');
          if (host && /^[a-zA-Z0-9.-]+$/.test(host)) {
            funnelUrl = sanitizeHttpsUrl(`https://${host}`);
            break;
          }
        }
      }
    }
    if (!funnelUrl && current.dnsName && funnelEnabled) {
      funnelUrl = sanitizeHttpsUrl(`https://${current.dnsName}`);
    }
    return {
      ...current,
      funnelEnabled,
      funnelUrl,
    };
  } catch {
    return current;
  }
}

/** Remove any secret-looking material before passing Remote setup context to Side chat. */
export function redactSecretsForChat(text: string): string {
  return text
    .replace(/\b(?:pin|token|secret|auth|authorization|bearer|password|key|apikey|api_key)\s*[:=]\s*["']?[^\s"',}]+["']?/gi, '[DISENSOR]')
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [DISENSOR]')
    .replace(/\b(?:sk-[A-Za-z0-9_-]{12,}|tskey-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{16,}|xox[abprs]-[A-Za-z0-9-]{12,}|AIza[A-Za-z0-9_-]{20,})\b/g, '[DISENSOR]')
    .replace(/\b[0-9a-f]{32,}\b/gi, '[DISENSOR]')
    .replace(/(?<![\w-])\d{6}(?![\w-])/g, '[PIN-DISENSOR]')
    .replace(/(https?:\/\/[^\s)?#]+)\?[^\s)#]+/gi, '$1?[QUERY-DISENSOR]');
}

/**
 * Build a strictly secret-free Indonesian prompt for opening Side chat help during Remote setup.
 */
export function buildRemoteSideChatPrompt(context: {
  hostName: string;
  tailscale: TailscaleStatus;
  remoteEnabled: boolean;
  launchAtLogin: boolean;
}): string {
  const safeHost = redactSecretsForChat(context.hostName.trim() || 'Mac Lokal');
  const safeUrl = context.tailscale.funnelUrl ? sanitizeHttpsUrl(context.tailscale.funnelUrl) ?? 'belum tersedia' : 'belum tersedia';
  const lines = [
    'Bantu saya memeriksa konfigurasi StasiunAI Remote (tanpa kredensial atau rahasia).',
    `- Nama host: ${safeHost}`,
    `- Remote aktif: ${context.remoteEnabled ? 'ya' : 'tidak'}`,
    `- Jalankan saat login: ${context.launchAtLogin ? 'ya' : 'tidak'}`,
    `- Tailscale terpasang: ${context.tailscale.installed ? 'ya' : 'belum'}`,
    `- Tailscale login: ${context.tailscale.loggedIn ? 'ya' : 'belum'}`,
    `- Status backend: ${redactSecretsForChat(context.tailscale.backendState)}`,
    `- Funnel aktif: ${context.tailscale.funnelEnabled ? 'ya' : 'tidak'}`,
    `- URL Funnel publik: ${safeUrl}`,
    `Panduan resmi Funnel: ${TAILSCALE_FUNNEL_DOCS_URL}`,
    'Catatan: Jangan minta PIN, token pairing, QR payload, atau file kredensial.',
  ];
  return lines.join('\n');
}
