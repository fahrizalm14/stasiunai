// Quit confirmation of the Tauri app. The native side shows the dialog, so it needs the current text up front.
import { t } from '../core/i18n/index.js';
import type { QuitGuard } from '../platform/tauri.js';
import type { CloseGuardState } from './close-guard.js';

const CHECK_MS = 1_000;

/** Null when quitting loses nothing. */
export function quitGuard(state: Omit<CloseGuardState, 'platformMode'>): QuitGuard | null {
  const reasons = [
    state.runningCount > 0 && t('quit.running', { count: state.runningCount }),
    state.hasBackgroundWork && t('quit.background'),
    state.queuedCount > 0 && t('quit.queued', { count: state.queuedCount }),
    state.hasDirtyFiles && t('quit.dirty'),
  ].filter(reason => typeof reason === 'string');
  if (!reasons.length) return null;
  return { title: t('quit.title'), message: reasons.join('\n'), quit: t('quit.confirm'), cancel: t('quit.cancel') };
}

/** Report changes right after a store update; the timer also catches editor changes, which the store does not see. */
export function bindQuitGuard(
  subscribe: (listener: () => void) => unknown,
  read: () => QuitGuard | null,
  report: (guard: QuitGuard | null) => Promise<void>,
): void {
  let sent = '';
  function sync() {
    const guard = read();
    const next = JSON.stringify(guard);
    if (next === sent) return;
    sent = next;
    report(guard).catch(() => { sent = ''; });
  }
  subscribe(sync);
  setInterval(sync, CHECK_MS);
  sync();
}

/** Report idle-sleep prevention only when work starts or all work finishes, retrying after errors. */
export function bindPreventSleep(
  subscribe: (listener: () => void) => unknown,
  read: () => boolean,
  report: (active: boolean) => Promise<void>,
): void {
  let sent: boolean | null = null;
  function sync() {
    const next = read();
    if (next === sent) return;
    sent = next;
    report(next).catch(() => { sent = null; });
  }
  subscribe(sync);
  sync();
}
