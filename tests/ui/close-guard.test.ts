import { expect, test } from 'bun:test';
import { bindCloseGuard, shouldConfirmBeforeUnload } from '../../src/ui/close-guard.js';

const idleState = (platformMode: string) => ({
  platformMode,
  runningCount: 0,
  hasBackgroundWork: false,
  queuedCount: 0,
  hasDirtyFiles: false,
});

test('always requests close confirmation in desktop mode even when idle', () => {
  expect(shouldConfirmBeforeUnload(idleState('desktop'))).toBe(true);
});

test('skips close confirmation when idle in non-desktop modes', () => {
  for (const mode of ['tauri', 'bridge', 'fake', 'demo', 'loading', 'install', 'unavailable']) {
    expect(shouldConfirmBeforeUnload(idleState(mode))).toBe(false);
  }
});

test('requests close confirmation in non-desktop modes when busy or dirty', () => {
  expect(shouldConfirmBeforeUnload({ ...idleState('bridge'), runningCount: 1 })).toBe(true);
  expect(shouldConfirmBeforeUnload({ ...idleState('bridge'), hasBackgroundWork: true })).toBe(true);
  expect(shouldConfirmBeforeUnload({ ...idleState('bridge'), queuedCount: 2 })).toBe(true);
  expect(shouldConfirmBeforeUnload({ ...idleState('bridge'), hasDirtyFiles: true })).toBe(true);
});

test('bindCloseGuard prevents beforeunload only when check returns true and supports unsubscribe', () => {
  const listeners = new Map<string, (event: BeforeUnloadEvent) => void>();
  const target: Pick<Window, 'addEventListener' | 'removeEventListener'> = {
    addEventListener(type: string, fn: EventListenerOrEventListenerObject) {
      if (typeof fn === 'function') listeners.set(type, fn as (event: BeforeUnloadEvent) => void);
    },
    removeEventListener(type: string, fn: EventListenerOrEventListenerObject) {
      if (listeners.get(type) === fn) listeners.delete(type);
    },
  };

  let shouldConfirm = false;
  const unbind = bindCloseGuard(target, () => shouldConfirm);
  const handler = listeners.get('beforeunload');
  expect(typeof handler).toBe('function');

  const idleEvent = {
    prevented: false,
    returnValue: undefined as unknown,
    preventDefault() { this.prevented = true; },
  };
  handler?.(idleEvent as unknown as BeforeUnloadEvent);
  expect(idleEvent.prevented).toBe(false);
  expect(idleEvent.returnValue).toBeUndefined();

  shouldConfirm = true;
  const confirmEvent = {
    prevented: false,
    returnValue: undefined as unknown,
    preventDefault() { this.prevented = true; },
  };
  handler?.(confirmEvent as unknown as BeforeUnloadEvent);
  expect(confirmEvent.prevented).toBe(true);
  expect(confirmEvent.returnValue).toBe('');

  unbind();
  expect(listeners.has('beforeunload')).toBe(false);
});
