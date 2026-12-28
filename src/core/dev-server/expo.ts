import type { Platform } from '../../platform/contract.js';

export interface ExpoEndpoint {
  host: string;
  port: number;
  localOnly: boolean;
  web?: boolean;
}

function privateIp(host: string) {
  const parts = host.split('.');
  if (parts.length !== 4 || parts.some(part => !/^(0|[1-9]\d{0,2})$/.test(part) || Number(part) > 255)) return false;
  const [a, b] = parts.map(Number);
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

// Keep only an Expo Go endpoint. Never pass arbitrary CLI URLs, paths or query strings to a scanner.
export function expoEndpoint(line: string): ExpoEndpoint | null {
  const match = /(?:^|\s)exp:\/\/(localhost|[\d.]+):(\d{1,5})\/?(?=\s|$)/i.exec(line);
  if (!match) return null;
  const host = match[1];
  const port = Number(match[2]);
  const localOnly = /^(localhost|127\.0\.0\.1)$/i.test(host);
  if ((!localOnly && !privateIp(host)) || !port || port > 65535) return null;
  return { host, port, localOnly };
}

// Non-interactive Expo often prints only "Waiting on http://localhost:<port>".
export async function expoAddress(platform: Platform, endpoint: ExpoEndpoint): Promise<string> {
  if (!endpoint.port || endpoint.localOnly) return '';
  let host = endpoint.host;
  if (!host) {
    try {
      const result = await platform.proc.run('/sbin/ifconfig', ['-a'], { timeout: 3000 });
      if (result.code !== 0) return '';
      for (const block of result.stdout.split(/(?=^\S)/m)) {
        if (!/^en\d+:/.test(block) || /status: inactive/.test(block)) continue;
        const ip = /\binet\s+([\d.]+)\s/.exec(block)?.[1];
        if (ip && privateIp(ip)) { host = ip; break; }
      }
    } catch { return ''; }
  }
  return privateIp(host) ? `exp://${host}:${endpoint.port}` : '';
}
