// Replaces src/startup.js in the prototype bundle (see build.js).
import { listModels } from '../../../src/core/agents/models.js';
import { renderAppIconDataUrl } from '../../../src/ui/icon.js';
import { createTauriPlatform } from './tauri-platform.js';
import { runGate } from './gate.js';

/** Folders macOS guards with its own prompt. */
const GUARDED_FOLDERS = ['Desktop', 'Documents', 'Downloads'];
/** A slow or hung CLI must not hold the splash; its list keeps loading behind the app. */
const MODEL_WAIT_MS = 8_000;

/** A modal dialog covers the app, its banners included, until startup is done. */
function showSplash() {
  const dialog = document.createElement('dialog');
  dialog.className = 'startup-splash';
  dialog.style.cssText = 'width:100vw;height:100vh;max-width:none;max-height:none;margin:0;border:0;padding:24px;'
    + 'display:flex;flex-direction:column;align-items:center;justify-content:center;gap:20px;'
    + 'background:var(--bg-app);color:var(--text-primary);font-family:var(--font-sans);text-align:center;outline:none';
  const logo = document.createElement('img');
  logo.src = renderAppIconDataUrl(256);
  logo.alt = '';
  logo.width = logo.height = 96;
  const message = document.createElement('p');
  message.setAttribute('role', 'status');
  message.style.margin = '0';
  message.textContent = 'Sebentar ya, StasiunAI sedang disiapkan…';
  const loader = document.createElement('div');
  loader.setAttribute('aria-hidden', 'true');
  loader.style.cssText = 'width:24px;height:24px;border-radius:50%;border:3px solid var(--surface-pill);border-top-color:#4285F4';
  dialog.append(logo, message, loader);
  loader.animate([{ transform: 'rotate(0deg)' }, { transform: 'rotate(360deg)' }], { duration: 800, iterations: Infinity });
  dialog.addEventListener('cancel', event => event.preventDefault());
  // The app listens for shortcuts on `window`; none may act behind the splash.
  dialog.addEventListener('keydown', event => event.stopPropagation());
  document.body.append(dialog);
  dialog.showModal();
  return { close: () => dialog.remove() };
}

/** Touch each guarded folder now, one prompt at a time, so none appears in the middle of a chat. */
async function requestFolderAccess(platform) {
  // `fs.home()` is the stand-in home; macOS guards the folders in the real one.
  const home = (await platform.proc.run('/usr/bin/printenv', ['HOME'])).stdout.trim();
  if (!home.startsWith('/')) return;
  for (const name of GUARDED_FOLDERS) {
    // A refusal is the user's answer; the app keeps working without that folder.
    await platform.fs.list(`${home}/${name}`).catch(() => {});
  }
}

/** The host denies new windows, so web links go to the default browser. Frames cannot reach this listener. */
function openWebLinksOutside(platform) {
  document.addEventListener('click', event => {
    const link = /** @type {Element} */ (event.target).closest?.('a[href]');
    const url = /** @type {HTMLAnchorElement | null} */ (link)?.href ?? '';
    if (event.defaultPrevented || !/^https?:/i.test(url)) return;
    event.preventDefault();
    void platform.proc.run('/usr/bin/open', [url]);
  });
}

export async function detectPlatform({ activate }) {
  const { invoke } = /** @type {any} */ (window).__TAURI__.core;
  // Before the first await: otherwise the app paints, with its own loading banner, ahead of the splash.
  const cover = showSplash();
  requestAnimationFrame(() => {
    const first = document.querySelector('.startup-splash[open]') ? 'first-frame-splash' : 'first-frame-app';
    void invoke('gate_mark', { name: first });
    setTimeout(() => void invoke('gate_mark', { name: 'shell-painted' }));
  });
  const platform = createTauriPlatform();
  const { options } = await invoke('gate_info');
  // Automated runs measure startup and must not stop at a system prompt.
  if (options.suite) cover.close();
  const splash = options.suite ? null : cover;
  try {
    if (splash && !options.eval) {
      // Asking early is a convenience; a failure here must not stop the app from starting.
      await requestFolderAccess(platform).catch(() => {});
    }
    openWebLinksOutside(platform);
    await activate('desktop', platform);
    // The overlay title bar leaves these headers to stand in for it: drag to move, double-click to zoom.
    for (const header of document.querySelectorAll('.chat-topbar, .sidebar-brand')) {
      header.setAttribute('data-tauri-drag-region', 'deep');
    }
    if (splash) {
      // Fills the catalog cache the model menu reads, so it opens without a loading state.
      const catalogs = Promise.allSettled(['claude', 'codex', 'agy'].map(agent => listModels(agent, platform)));
      await Promise.race([catalogs, new Promise(done => setTimeout(done, MODEL_WAIT_MS))]);
    }
  } finally {
    splash?.close();
  }
  await invoke('gate_mark', { name: 'ready' });
  await runGate(platform);
}
