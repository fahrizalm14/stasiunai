// First screen of the app. It covers the shell until the history is open and running turns are followed again,
// so nobody types into a chat list that is still empty.
import { t } from '../core/i18n/index.js';
import { createBrandMarkSvg } from './icon.js';
import type { AppState } from './state.js';

type OpeningState = Pick<AppState, 'platformMode' | 'storageOpening' | 'restoringQueue' | 'preloadingModels'>;

/** Text for the current step, or '' once the app can be used. A failed step ends the wait; its banner explains it. */
export function openingStep(state: OpeningState): string {
  if (state.platformMode === 'loading') return t('opening.platform');
  if (state.storageOpening) return t('opening.storage');
  if (state.restoringQueue) return t('opening.sessions');
  if (state.preloadingModels) return t('opening.models');
  return '';
}

export function createOpeningScreen(shell: HTMLElement) {
  const el = document.createElement('div');
  el.className = 'opening-screen';
  // The window has no other drag area while this screen covers the top bar.
  el.setAttribute('data-tauri-drag-region', '');
  const status = document.createElement('p');
  status.className = 'opening-screen-status';
  status.setAttribute('role', 'status');
  el.append(createBrandMarkSvg(), status);
  // Without this, Tab reaches the controls behind the screen.
  const covered = [...shell.children].filter((node): node is HTMLElement => 'inert' in node && !(node as HTMLElement).inert);
  for (const node of covered) node.inert = true;
  shell.append(el);
  let open = true;

  return {
    isOpen: () => open,
    /** Later work, such as retrying the storage, never brings the screen back. */
    render(state: OpeningState) {
      if (!open) return;
      const step = openingStep(state);
      if (step) {
        if (status.textContent !== step) status.textContent = step;
        return;
      }
      open = false;
      for (const node of covered) node.inert = false;
      el.remove();
    },
  };
}
