// Guard against accidental window close or reload using the standard beforeunload hook.
// Note: inside the Claude artifact desktop runtime (contract 0.2.110), window.confirm() is blocked
// and no custom close/quit API is exposed on desktop.window or desktop.app, so beforeunload is the
// only documented lifecycle hook available to request confirmation before closing.

export interface CloseGuardState {
  platformMode: string;
  runningCount: number;
  hasBackgroundWork: boolean;
  queuedCount: number;
  hasDirtyFiles: boolean;
}

/**
 * Determine whether closing or reloading the window should ask for confirmation.
 * In desktop mode, always confirm so the app does not close immediately (closing stops local agents).
 * In other modes, confirm only while work is active or files are unsaved.
 * The Tauri app hides its window on close and asks before quitting instead (quit-guard.ts).
 */
export function shouldConfirmBeforeUnload(state: CloseGuardState): boolean {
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
 * Returns an unsubscribe callback.
 */
export function bindCloseGuard(
  target: Pick<Window, 'addEventListener' | 'removeEventListener'>,
  shouldConfirm: () => boolean,
): () => void {
  const handleBeforeUnload = (event: BeforeUnloadEvent): void => {
    if (!shouldConfirm()) return;
    event.preventDefault();
    event.returnValue = '';
  };
  target.addEventListener('beforeunload', handleBeforeUnload);
  return () => target.removeEventListener('beforeunload', handleBeforeUnload);
}
