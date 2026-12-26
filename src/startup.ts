import { probeDesktop, createPlatform as createDesktopPlatform, initDesktopWindow, requestInstall, openInstalledApp, setDockIcon } from './platform/desktop.js';
import { createRelaySessions } from './platform/relay-sessions.js';
import { createTauriPlatform, createTauriRelay, isTauri, keepTauriLinksOutside } from './platform/tauri.js';
import { createDemoPlatform } from './ui/demo.js';
import { renderAppIconDataUrl, watchIconMode } from './ui/icon.js';
import { renderInstallGate } from './ui/gate.js';
import type { Platform } from './platform/contract.js';
import type { HostPlatform } from './platform/sessions.js';
import type { Store } from './ui/state.js';

interface DetectPlatformOptions {
  root: HTMLElement | null;
  store: Store;
  activate: (mode: 'desktop' | 'tauri' | 'bridge' | 'demo' | 'fake', platform: Platform) => Promise<void>;
}

/**
 * Detect and initialize platform: desktop -> bridge -> fake/demo, or install gate.
 */
export async function detectPlatform({ root, store, activate }: DetectPlatformOptions) {
  if (isTauri()) {
    keepTauriLinksOutside();
    const platform: HostPlatform = { ...createTauriPlatform(), sessions: createRelaySessions(createTauriRelay()) };
    // The model menu then opens without a loading state.
    store.state.preloadingModels = true;
    await activate('tauri', platform);
    return;
  }

  const loopback = ['127.0.0.1', 'localhost'].includes(location.hostname);
  const query = new URLSearchParams(location.search);

  if (typeof (window as Window & { claude?: { use?: unknown } }).claude?.use === 'function') {
    const probe = await probeDesktop();

    if (probe.installed && probe.desktop) {
      const iconDataUrl = renderAppIconDataUrl(256);
      await initDesktopWindow(probe.desktop, iconDataUrl);
      // Keep the dock icon in step with the light or dark theme.
      watchIconMode(mode => setDockIcon(probe.desktop, renderAppIconDataUrl(256, mode)));
      await activate('desktop', await createDesktopPlatform(probe.desktop));
      return;
    }

    // Outside installed app inside Claude frame: show Install/Open gate per desktop-api.md
    store.state.platformMode = 'install';
    store.state.installState = probe.installState;
    if (root) {
      renderInstallGate(root, {
        installState: probe.installState,
        onInstall: () => requestInstall(probe.desktop),
        onOpen: () => openInstalledApp(probe.desktop),
      });
    }
    return;
  }

  if (loopback && query.has('token') && query.get('demo') !== '1') {
    if (location.hostname !== '127.0.0.1') {
      throw new Error('Buka URL bridge yang tercetak di terminal dengan alamat 127.0.0.1.');
    }
    try {
      const { createPlatform } = await import('./platform/bridge.js');
      await activate('bridge', await createPlatform());
    } catch {
      throw new Error('Gagal terhubung ke bridge. Pastikan server aktif dan buka URL bertoken dari terminal.');
    }
    return;
  }

  if (loopback || location.protocol === 'file:') {
    if (query.get('demo') === '1') await activate('demo', createDemoPlatform());
    else {
      const { createPlatform } = await import('./platform/fake.js');
      await activate('fake', createPlatform());
    }
    return;
  }

  store.state.platformMode = 'install';
  store.state.installState = 'unavailable';
  if (root) {
    renderInstallGate(root, {
      installState: 'unavailable',
      onInstall: async () => {},
      onOpen: async () => {},
    });
  }
}
