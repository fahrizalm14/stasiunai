// Install/Open desktop app gate and desktop permission banner. Settings lives in settings-dialog.js.

import { createBrandMarkSvg } from './icon.js';
import { setButtonBusy } from './spinner.js';
import { onLocaleChange, t } from '../core/i18n/index.js';

export { createSettingsDialog } from './settings-dialog.js';

/**
 * Render the standalone Install / Open App gate screen (per docs/reference/desktop-api.md).
 * @param {HTMLElement} root
 * @param {{
 *   installState: 'available'|'installed'|'unavailable',
 *   onInstall: () => Promise<void>,
 *   onOpen: () => Promise<void>,
 * }} opts
 */
export function renderInstallGate(root, opts) {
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
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn-primary';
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
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn-primary';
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
    const reinstallBtn = document.createElement('button');
    reinstallBtn.type = 'button';
    reinstallBtn.className = 'btn-secondary';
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
    desc.textContent = 'This only runs as a desktop app; install from the Claude desktop app.';
  }

  screen.appendChild(card);
  root.replaceChildren(screen);
}

/**
 * Create the in-app permission banner (only shown in desktop mode when accessState !== 'granted').
 * Permission requests happen strictly from the user's button click.
 * @param {HTMLElement} container
 * @param {{ onRequestAccess: () => Promise<void> }} handlers
 */
export function createPermissionBanner(container, handlers) {
  container.className = 'permission-banner';
  container.hidden = true;

  const text = document.createElement('span');
  text.className = 'permission-text';

  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'btn-permission';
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
  let last = null;
  onLocaleChange(() => { if (last) render(.../** @type {Parameters<typeof render>} */ (last)); });

  /**
   * @param {'loading'|'desktop'|'bridge'|'fake'|'demo'|'install'|'unavailable'} platformMode
   * @param {'unknown'|'granted'|'prompt'|'denied'|'unavailable'} accessState
   */
  function render(platformMode, accessState) {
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
