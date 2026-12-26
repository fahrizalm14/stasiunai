import { expect, test } from 'bun:test';
import { bindCloseGuard, shouldConfirmBeforeUnload } from '../../src/ui/close-guard.js';

const idleState = (platformMode) => ({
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
  for (const mode of ['bridge', 'fake', 'demo', 'loading', 'install', 'unavailable']) {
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
  const listeners = new Map();
  const target = {
    addEventListener(type, fn) { listeners.set(type, fn); },
    removeEventListener(type, fn) {
      if (listeners.get(type) === fn) listeners.delete(type);
    },
  };

  let shouldConfirm = false;
  const unbind = bindCloseGuard(target, () => shouldConfirm);
  const handler = listeners.get('beforeunload');
  expect(typeof handler).toBe('function');

  const idleEvent = {
    prevented: false,
    returnValue: undefined,
    preventDefault() { this.prevented = true; },
  };
  handler(idleEvent);
  expect(idleEvent.prevented).toBe(false);
  expect(idleEvent.returnValue).toBeUndefined();

  shouldConfirm = true;
  const confirmEvent = {
    prevented: false,
    returnValue: undefined,
    preventDefault() { this.prevented = true; },
  };
  handler(confirmEvent);
  expect(confirmEvent.prevented).toBe(true);
  expect(confirmEvent.returnValue).toBe('');

  unbind();
  expect(listeners.has('beforeunload')).toBe(false);
});
