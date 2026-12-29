import { createUiButton } from './primitives.js';
// Install/Open desktop app gate and desktop permission banner. Settings lives in settings-dialog.js.

import { createBrandMarkSvg } from './icon.js';
import { setButtonBusy } from './spinner.js';
import { onLocaleChange, t } from '../core/i18n/index.js';
import type { AppState } from './state.js';

export { createSettingsDialog } from './settings-dialog.js';

export interface InstallGateOptions {
  installState: 'available' | 'installed' | 'unavailable';
  onInstall: () => Promise<void>;
  onOpen: () => Promise<void>;
}

/** Render the standalone Install / Open App gate screen (per docs/reference/desktop-api.md). */
export function renderInstallGate(root: HTMLElement, opts: InstallGateOptions): void {
  const screen = document.createElement('main');
  screen.className = 'gate-screen';

  const card = document.createElement('section');
  card.className = 'gate-card';

  const logoWrap = document.createElement('div');
  logoWrap.className = 'gate-logo';
  logoWrap.appendChild(createBrandMarkSvg(48));

  const heading = document.createElement('h1');
  heading.className = 'gate-title';
  heading.textContent = 'StasiunAI';

  const desc = document.createElement('p');
  desc.className = 'gate-desc';

  card.append(logoWrap, heading, desc);

  const statusNote = document.createElement('p');
  statusNote.className = 'gate-status';
  statusNote.hidden = true;

  if (opts.installState === 'available') {
    desc.textContent = 'Install StasiunAI as a desktop app to run local CLI agents on your Mac.';
    const btn = createUiButton({ variant: 'primary', className: 'btn-primary' });
    btn.textContent = 'Install as app';
    btn.addEventListener('click', async () => {
      setButtonBusy(btn, true, 'Memasang…');
      statusNote.hidden = true;
      try {
        await opts.onInstall();
      } catch (err) {
        statusNote.textContent = err instanceof Error ? err.message : 'Failed to start installation.';
        statusNote.hidden = false;
        setButtonBusy(btn, false);
      }
    });
    card.append(btn, statusNote);
  } else if (opts.installState === 'installed') {
    desc.textContent = 'StasiunAI is already installed on your Mac. Open the app to start chatting.';
    const btn = createUiButton({ variant: 'primary', className: 'btn-primary' });
    btn.textContent = 'Open app';
    btn.addEventListener('click', async () => {
      setButtonBusy(btn, true, 'Membuka…');
      statusNote.hidden = true;
      try {
        await opts.onOpen();
      } catch (err) {
        statusNote.textContent = err instanceof Error ? err.message : 'Gagal membuka aplikasi.';
        statusNote.hidden = false;
      } finally {
        setButtonBusy(btn, false);
      }
    });
    // Claude desktop may still report "installed" after the app was deleted in Finder.
    const reinstallBtn = createUiButton({ variant: 'secondary', className: 'btn-secondary' });
    reinstallBtn.textContent = 'Reinstall';
    reinstallBtn.title = 'Pakai ini bila app sudah dihapus tetapi masih dianggap terpasang';
    reinstallBtn.addEventListener('click', async () => {
      setButtonBusy(reinstallBtn, true, 'Installing…');
      statusNote.hidden = true;
      try {
        await opts.onInstall();
      } catch (err) {
        statusNote.textContent = err instanceof Error ? err.message : 'Failed to reinstall.';
        statusNote.hidden = false;
      } finally {
        setButtonBusy(reinstallBtn, false);
      }
    });
    const actions = document.createElement('div');
    actions.className = 'gate-actions';
    actions.append(btn, reinstallBtn);
    card.append(actions, statusNote);
  } else {
    desc.textContent = t('gate.desktop_only');
  }

  screen.appendChild(card);
  root.replaceChildren(screen);
}

/** Screen of the phone page while the Mac has not answered; `onRetry` is set once the attempts ran out. */
export function renderRemoteWaiting(root: HTMLElement, onRetry?: () => void): void {
  const screen = document.createElement('main');
  screen.className = 'gate-screen is-remote-client';
  const card = document.createElement('section');
  card.className = 'gate-card';
  const logoWrap = document.createElement('div');
  logoWrap.className = 'gate-logo';
  logoWrap.appendChild(createBrandMarkSvg(48));
  const heading = document.createElement('h1');
  heading.className = 'gate-title';
  heading.textContent = onRetry ? t('gate.remote_unreachable') : 'StasiunAI';
  const desc = document.createElement('p');
  desc.className = 'gate-desc';
  desc.setAttribute('role', 'status');
  desc.textContent = t(onRetry ? 'gate.remote_unreachable_hint' : 'gate.remote_connecting');
  card.append(logoWrap, heading, desc);
  if (onRetry) {
    const btn = createUiButton({ variant: 'primary', className: 'btn-primary' });
    btn.textContent = t('gate.remote_retry');
    btn.addEventListener('click', onRetry);
    card.append(btn);
  }
  screen.appendChild(card);
  root.replaceChildren(screen);
}

/**
 * Create the in-app permission banner (only shown in desktop mode when accessState !== 'granted').
 * Permission requests happen strictly from the user's button click.
 */
export function createPermissionBanner(
  container: HTMLElement,
  handlers: { onRequestAccess: () => Promise<void> },
) {
  container.className = 'permission-banner';
  container.hidden = true;

  const text = document.createElement('span');
  text.className = 'permission-text';

  const btn = createUiButton({ variant: 'custom', className: 'btn-permission' });
  btn.addEventListener('click', async () => {
    setButtonBusy(btn, true, t('permission.requesting'));
    try {
      await handlers.onRequestAccess();
    } catch {
      text.textContent = t('permission.request_failed');
    } finally {
      setButtonBusy(btn, false);
    }
  });

  container.append(text, btn);

  /** Last arguments passed to render, so a language switch can redraw the banner. */
  let last: [AppState['platformMode'], AppState['accessState']] | null = null;
  onLocaleChange(() => { if (last) render(last[0], last[1]); });

  function render(platformMode: AppState['platformMode'], accessState: AppState['accessState']): void {
    last = [platformMode, accessState];
    if (platformMode !== 'desktop' || accessState === 'granted' || accessState === 'unknown') {
      container.hidden = true;
      return;
    }

    container.hidden = false;
    if (accessState === 'denied') {
      text.textContent = t('permission.denied');
      btn.textContent = t('permission.manage');
      btn.hidden = false;
    } else if (accessState === 'unavailable') {
      text.textContent = t('permission.unavailable');
      btn.hidden = true;
    } else {
      text.textContent = t('permission.prompt');
      btn.textContent = t('permission.allow');
      btn.hidden = false;
    }
  }

  return { render };
}
