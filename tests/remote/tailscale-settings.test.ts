import { describe, expect, test } from 'bun:test';
import {
  TAILSCALE_FUNNEL_DOCS_URL,
  buildRemoteSideChatPrompt,
  parseTailscaleFunnelJson,
  parseTailscaleStatusJson,
  redactSecretsForChat,
  tailscaleFunnelGuideCommand,
  tailscaleFunnelStatusCommand,
  tailscaleStatusCommand,
} from '../../src/core/remote/tailscale.js';
import { createDefaultRemoteSettings, createRemoteSettingsStore } from '../../src/core/remote/settings.js';
import type { RemoteStorageAdapter } from '../../src/core/remote/types.js';
import { createRemoteController } from '../../src/ui/remote-controller.js';
import type { Platform, RunOptions } from '../../src/platform/contract.js';

function memoryStorage(): RemoteStorageAdapter & { raw: string | null } {
  const box: { raw: string | null } = { raw: null };
  return {
    get raw() { return box.raw; },
    async read() { return box.raw; },
    async write(data: string) { box.raw = data; },
  };
}

describe('Tailscale helpers & command safety', () => {
  test('builds absolute shell-free Tailscale commands and rejects unsafe paths', () => {
    expect(tailscaleStatusCommand('/opt/homebrew/bin/tailscale')).toEqual({
      command: '/opt/homebrew/bin/tailscale',
      args: ['status', '--json'],
      env: { TAILSCALE_BE_CLI: '1' },
    });
    expect(tailscaleFunnelStatusCommand('/usr/local/bin/tailscale')).toEqual({
      command: '/usr/local/bin/tailscale',
      args: ['funnel', 'status', '--json'],
      env: { TAILSCALE_BE_CLI: '1' },
    });
    expect(() => tailscaleStatusCommand('tailscale')).toThrow();
    expect(() => tailscaleStatusCommand('/usr/bin/tailscale\nrm -rf /')).toThrow();
    expect(tailscaleFunnelGuideCommand(4173)).toBe('tailscale funnel --bg 4173');
    expect(() => tailscaleFunnelGuideCommand(0)).toThrow();
    expect(() => tailscaleFunnelGuideCommand(70000)).toThrow();
  });

  test('parses Tailscale status and Funnel JSON safely while stripping query strings', () => {
    const status = parseTailscaleStatusJson(JSON.stringify({
      BackendState: 'Running',
      Self: { DNSName: 'mac-rumah.tailnet.ts.net.' },
    }), '/opt/homebrew/bin/tailscale');

    expect(status.installed).toBe(true);
    expect(status.loggedIn).toBe(true);
    expect(status.backendState).toBe('Running');
    expect(status.dnsName).toBe('mac-rumah.tailnet.ts.net');

    const withFunnel = parseTailscaleFunnelJson(JSON.stringify({
      AllowFunnel: { 'mac-rumah.tailnet.ts.net:443': true },
    }), status);
    expect(withFunnel.funnelEnabled).toBe(true);
    expect(withFunnel.funnelUrl).toBe('https://mac-rumah.tailnet.ts.net');

    const invalid = parseTailscaleStatusJson('not-json');
    expect(invalid.loggedIn).toBe(false);
    expect(invalid.error).toBeTruthy();

    const unsafeDns = parseTailscaleStatusJson(JSON.stringify({
      BackendState: 'Running',
      Self: { DNSName: 'bad host;id' },
    }), '/opt/homebrew/bin/tailscale');
    expect(unsafeDns.dnsName).toBeNull();
  });

  test('reads status in CLI mode when the app has no terminal environment', async () => {
    const binary = '/Applications/Tailscale.app/Contents/MacOS/Tailscale';
    const files = new Map<string, string>([[binary, '']]);
    const platform = {
      kind: 'bridge',
      fs: {
        home: async () => '/Users/test',
        exists: async (path: string) => files.has(path),
        readText: async (path: string) => {
          const value = files.get(path);
          if (value === undefined) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
          return value;
        },
        writeText: async (path: string, data: string) => { files.set(path, data); },
        mkdirp: async () => {},
      },
      proc: {
        // Mirrors the real binary: without the variable it starts the GUI and exits 0.
        run: async (_cmd: string, args: string[], opts?: RunOptions) => {
          const stdout = opts?.env?.TAILSCALE_BE_CLI !== '1'
            ? 'The Tailscale GUI failed to start: Another instance is already running.'
            : args[0] === 'funnel'
              ? JSON.stringify({ AllowFunnel: { 'mac-rumah.tailnet.ts.net:443': true } })
              : JSON.stringify({ BackendState: 'Running', Self: { DNSName: 'mac-rumah.tailnet.ts.net.' } });
          return { stdout, stderr: '', code: 0, signal: null, truncated: false };
        },
      },
    } as unknown as Platform;

    const controller = createRemoteController({ bootId: 'boot', defaultHostName: 'Mac Test' });
    await controller.init(platform);
    const status = await controller.settingsHandlers.getTailscaleStatus();
    expect(status.loggedIn).toBe(true);
    expect(status.backendState).toBe('Running');
    expect(status.funnelUrl).toBe('https://mac-rumah.tailnet.ts.net');
  });

  test('redacts PIN, tokens, Bearer headers, hex keys, and query params from Side chat prompts', () => {
    const secretSample = 'pin=123456 token=abcdef0123456789abcdef0123456789 Bearer superSecret.jwt https://example.ts.net/?pairing=xyz';
    const clean = redactSecretsForChat(secretSample);
    expect(clean).not.toContain('123456');
    expect(clean).not.toContain('abcdef0123456789abcdef0123456789');
    expect(clean).not.toContain('superSecret.jwt');
    expect(clean).not.toContain('pairing=xyz');

    const prompt = buildRemoteSideChatPrompt({
      hostName: 'Mac pin=654321',
      tailscale: {
        installed: true,
        loggedIn: true,
        backendState: 'Running',
        dnsName: 'mac.tailnet.ts.net',
        funnelEnabled: true,
        funnelUrl: 'https://mac.tailnet.ts.net/?token=leak',
        binaryPath: '/opt/homebrew/bin/tailscale',
      },
      remoteEnabled: true,
      launchAtLogin: false,
    });
    expect(prompt).toContain(TAILSCALE_FUNNEL_DOCS_URL);
    expect(prompt).toContain('https://mac.tailnet.ts.net');
    expect(prompt).not.toContain('654321');
    expect(prompt).not.toContain('token=leak');
  });
});

describe('Remote settings store', () => {
  test('defaults to disabled and preserves local access when turned off', async () => {
    const defaults = createDefaultRemoteSettings('Mac Kantor');
    expect(defaults.enabled).toBe(false);
    expect(defaults.launchAtLogin).toBe(false);
    expect(defaults.keepAliveOnClose).toBe(true);
    expect(defaults.used).toBe(false);

    const storage = memoryStorage();
    let internetClosed = 0;
    let internetReady = 0;
    const store = createRemoteSettingsStore(storage, {
      defaultHostName: 'Mac Kantor',
      onCloseInternetAccess: () => { internetClosed += 1; },
      onInternetReady: () => { internetReady += 1; },
    });

    await store.load();
    expect(store.get().enabled).toBe(false);

    const enabled = await store.setEnabled(true);
    expect(enabled.state.enabled).toBe(true);
    expect(enabled.state.used).toBe(true);
    expect(enabled.localAccessPreserved).toBe(true);

    // Restores after macOS login / restart without requiring a new QR scan.
    const ready = await store.restoreWhenReady({
      installed: true,
      loggedIn: true,
      backendState: 'Running',
      dnsName: 'mac-kantor.tailnet.ts.net',
      funnelEnabled: true,
      funnelUrl: 'https://mac-kantor.tailnet.ts.net',
      binaryPath: '/opt/homebrew/bin/tailscale',
    }, 1000);
    expect(ready.restored).toBe(true);
    expect(ready.state.funnelUrl).toBe('https://mac-kantor.tailnet.ts.net');
    expect(ready.state.lastReadyAt).toBe(1000);
    expect(internetReady).toBe(1);

    // Turning off closes internet exposure while preserving local access.
    const disabled = await store.setEnabled(false);
    expect(disabled.state.enabled).toBe(false);
    expect(disabled.localAccessPreserved).toBe(true);
    expect(disabled.state.used).toBe(true);
    expect(internetClosed).toBe(1);

    // Does not restore while Remote is disabled.
    const skipped = await store.restoreWhenReady({
      installed: true,
      loggedIn: true,
      backendState: 'Running',
      dnsName: 'mac-kantor.tailnet.ts.net',
      funnelEnabled: true,
      funnelUrl: 'https://mac-kantor.tailnet.ts.net',
      binaryPath: '/opt/homebrew/bin/tailscale',
    }, 2000);
    expect(skipped.restored).toBe(false);
  });
});
