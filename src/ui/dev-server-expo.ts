import { renderSVG } from 'uqr';
import { expoAddress, type ExpoEndpoint } from '../core/dev-server/expo.js';
import { t } from '../core/i18n/index.js';
import type { Platform } from '../platform/contract.js';
import { createDialogShell } from './dev-server-dialogs.js';
import { manageDialog } from './dialog-lifecycle.js';
import { createUiButton } from './primitives.js';

export function createExpoDialog(host: HTMLElement) {
  const { dialog, title, body, footer } = createDialogShell(host, 'dev-server-expo');
  const image = document.createElement('img');
  const address = document.createElement('code');
  const close = createUiButton({ label: t('dev_server.close') });
  footer.append(close);
  dialog.append(title, body, image, address, footer);
  const ctrl = manageDialog(dialog, title, close, 'expo-title');
  close.addEventListener('click', ctrl.close);
  let request = 0;
  dialog.addEventListener('close', () => { request++; });

  async function show(platform: Platform, endpoint: ExpoEndpoint, name: string) {
    const current = ++request;
    title.textContent = 'Expo Go · ' + name;
    close.textContent = t('dev_server.close');
    body.textContent = t('dev_server.expo_search');
    image.hidden = true;
    address.textContent = '';
    ctrl.open(close);
    const url = await expoAddress(platform, endpoint);
    if (request !== current || !dialog.open) return;
    if (!url) {
      body.textContent = t(endpoint.localOnly ? 'dev_server.expo_local' : 'dev_server.expo_missing');
      return;
    }
    body.textContent = t('dev_server.expo_scan');
    address.textContent = url;
    image.alt = 'QR Expo Go';
    image.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(renderSVG(url, { border: 4, pixelSize: 8 }));
    image.hidden = false;
  }
  return { show, close: ctrl.close };
}
