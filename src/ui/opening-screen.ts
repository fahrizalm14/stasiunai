// First screen of the app. It covers the shell until the history is open and running turns are followed again,
// so nobody types into a chat list that is still empty.
// When no agent CLI is installed, the screen turns into an install guide. "Lanjut" closes it, so the history stays openable.
import { t } from '../core/i18n/index.js';
import { AGENTS, getAgentLabel, installCommandsFor } from './agents.js';
import { createBrandMarkSvg } from './icon.js';
import type { AppState } from './state.js';

type OpeningState = Pick<AppState, 'platformMode' | 'storageOpening' | 'restoringQueue' | 'preloadingModels' | 'missingClis'>;

export interface OpeningScreenOptions {
  /** Checks every agent again, so a CLI installed while the app runs is found without a restart. */
  recheck: () => Promise<unknown>;
}

/** Text for the current step, or '' once the app can be used. A failed step ends the wait; its banner explains it. */
export function openingStep(state: OpeningState): string {
  if (state.platformMode === 'loading') return t('opening.platform');
  if (state.storageOpening) return t('opening.storage');
  if (state.restoringQueue) return t('opening.sessions');
  if (state.preloadingModels) return t('opening.models');
  return '';
}

/** True when no agent CLI is installed, so the install guide is shown. */
export function allClisMissing(state: Pick<AppState, 'missingClis'>): boolean {
  return AGENTS.every(agent => state.missingClis[agent.id]);
}

function createInstallGuide(recheck: () => Promise<unknown>, onContinue: () => void): HTMLElement {
  const guide = document.createElement('section');
  guide.className = 'opening-screen-guide';
  guide.setAttribute('aria-labelledby', 'opening-guide-title');

  const title = document.createElement('h2');
  title.id = 'opening-guide-title';
  title.className = 'opening-screen-guide-title';
  title.textContent = t('cli.guide.title');

  const body = document.createElement('p');
  body.className = 'opening-screen-guide-body';
  body.textContent = t('cli.guide.body');
  guide.append(title, body);

  for (const agent of AGENTS) {
    const section = document.createElement('div');
    section.className = 'opening-screen-guide-agent';
    const label = document.createElement('p');
    label.className = 'opening-screen-guide-label';
    label.textContent = t('cli.missing.title', { agent: getAgentLabel(agent.id) });
    section.append(label);
    for (const command of installCommandsFor(agent.id)) {
      const code = document.createElement('code');
      code.className = 'opening-screen-guide-command';
      code.textContent = command;
      section.append(code);
    }
    guide.append(section);
  }

  const actions = document.createElement('div');
  actions.className = 'opening-screen-guide-actions';
  const recheckBtn = document.createElement('button');
  recheckBtn.type = 'button';
  recheckBtn.className = 'btn-primary';
  recheckBtn.textContent = t('cli.missing.recheck');
  recheckBtn.addEventListener('click', () => {
    recheckBtn.disabled = true;
    void recheck().finally(() => { recheckBtn.disabled = false; });
  });
  const continueBtn = document.createElement('button');
  continueBtn.type = 'button';
  continueBtn.className = 'btn-secondary';
  continueBtn.textContent = t('cli.missing.continue');
  continueBtn.addEventListener('click', onContinue);
  actions.append(recheckBtn, continueBtn);
  guide.append(actions);
  return guide;
}

export function createOpeningScreen(shell: HTMLElement, { recheck }: OpeningScreenOptions) {
  const el = document.createElement('div');
  el.className = 'opening-screen';
  // The window has no other drag area while this screen covers the top bar.
  el.setAttribute('data-tauri-drag-region', '');
  const status = document.createElement('p');
  status.className = 'opening-screen-status';
  status.setAttribute('role', 'status');
  const guide = createInstallGuide(recheck, () => close());
  guide.hidden = true;
  el.append(createBrandMarkSvg(), status, guide);
  // Without this, Tab reaches the controls behind the screen.
  const covered = [...shell.children].filter((node): node is HTMLElement => 'inert' in node && !(node as HTMLElement).inert);
  for (const node of covered) node.inert = true;
  shell.append(el);
  let open = true;

  function close() {
    open = false;
    for (const node of covered) node.inert = false;
    el.remove();
  }

  return {
    isOpen: () => open,
    /** Later work, such as retrying the storage, never brings the screen back. */
    render(state: OpeningState) {
      if (!open) return;
      const step = openingStep(state);
      if (step) {
        guide.hidden = true;
        if (status.textContent !== step) status.textContent = step;
        return;
      }
      // Once Periksa lagi finds a CLI, the guide is no longer needed and the app opens.
      if (allClisMissing(state)) {
        status.textContent = '';
        guide.hidden = false;
        return;
      }
      close();
    },
  };
}
