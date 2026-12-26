// Guard against accidental window close or reload using the standard beforeunload hook.
// Note: inside the Claude artifact desktop runtime (contract 0.2.110), window.confirm() is blocked
// and no custom close/quit API is exposed on desktop.window or desktop.app, so beforeunload is the
// only documented lifecycle hook available to request confirmation before closing.

/**
 * Determine whether closing or reloading the window should ask for confirmation.
 * In desktop mode, always confirm so the app does not close immediately (closing stops local agents).
 * In other modes (bridge, fake, demo), confirm only while work is active or files are unsaved.
 * @param {{
 *   platformMode: string,
 *   runningCount: number,
 *   hasBackgroundWork: boolean,
 *   queuedCount: number,
 *   hasDirtyFiles: boolean,
 * }} state
 * @returns {boolean}
 */
export function shouldConfirmBeforeUnload(state) {
  if (state.platformMode === 'desktop') return true;
  return (
    state.runningCount > 0 ||
    state.hasBackgroundWork ||
    state.queuedCount > 0 ||
    state.hasDirtyFiles
  );
}

/**
 * Attach a beforeunload listener that prompts before closing when shouldConfirm() returns true.
 * @param {Pick<Window, 'addEventListener' | 'removeEventListener'>} target
 * @param {() => boolean} shouldConfirm
 * @returns {() => void} Unsubscribe callback.
 */
export function bindCloseGuard(target, shouldConfirm) {
  /** @param {BeforeUnloadEvent} event */
  const handleBeforeUnload = (event) => {
    if (!shouldConfirm()) return;
    event.preventDefault();
    event.returnValue = '';
  };
  target.addEventListener('beforeunload', handleBeforeUnload);
  return () => target.removeEventListener('beforeunload', handleBeforeUnload);
}
