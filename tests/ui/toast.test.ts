import { expect, test } from 'bun:test';
import { createToaster, type ToastTone } from '../../src/ui/toast.js';
import { childElements, requireItem, withDOM, type TestElement } from './dom-fixture.js';

const find = (el: TestElement, cls: string): TestElement =>
  requireItem(childElements(el), child => child.className.split(/\s+/).includes(cls), `.${cls}`);

test('toast shows text with an info tone by default and hides via the close button', () => withDOM(async root => {
  const toaster = createToaster(root);
  const el = find(root, 'toast');
  expect(el.hidden).toBe(true);

  toaster.show('Tersimpan');
  expect(el.hidden).toBe(false);
  expect(el.dataset.tone).toBe('info');
  expect(el.getAttribute('role')).toBe('status');
  expect(find(el, 'toast-text').textContent).toBe('Tersimpan');
  expect(find(el, 'toast-action').hidden).toBe(true);

  find(el, 'toast-close').dispatchEvent(new Event('click'));
  expect(el.hidden).toBe(true);
}));

test('error tone switches to an alert role; unknown tones fall back to info', () => withDOM(async root => {
  const toaster = createToaster(root);
  const el = find(root, 'toast');
  toaster.show('Gagal', { tone: 'error' });
  expect(el.dataset.tone).toBe('error');
  expect(el.getAttribute('role')).toBe('alert');
  // Exercise runtime fallback for an unrecognized tone string.
  toaster.show('Aneh', { tone: 'bogus' as ToastTone });
  expect(el.dataset.tone).toBe('info');
  expect(el.getAttribute('role')).toBe('status');
}));

test('action runs its handler once and closes the toast', () => withDOM(async root => {
  const toaster = createToaster(root);
  const el = find(root, 'toast');
  let calls = 0;
  toaster.show('Memori dihapus', { tone: 'success', actionLabel: 'Urungkan', onAction: () => { calls++; } });
  const action = find(el, 'toast-action');
  expect(action.hidden).toBe(false);
  expect(action.textContent).toBe('Urungkan');
  action.dispatchEvent(new Event('click'));
  action.dispatchEvent(new Event('click'));
  expect(calls).toBe(1);
  expect(el.hidden).toBe(true);
}));

test('the timer hides the toast and pauses while hovered', () => withDOM(async root => {
  const toaster = createToaster(root);
  const el = find(root, 'toast');
  toaster.show('Sebentar', { ms: 30 });
  el.dispatchEvent(new Event('pointerenter'));
  await new Promise(resolve => setTimeout(resolve, 60));
  expect(el.hidden).toBe(false);
  toaster.hide();
  toaster.show('Lagi', { ms: 20 });
  await new Promise(resolve => setTimeout(resolve, 50));
  expect(el.hidden).toBe(true);
}));

test('only Turn Dock request toasts play the chime after a user gesture', () => {
  let played = 0;
  const param = { setValueAtTime() {}, linearRampToValueAtTime() {}, exponentialRampToValueAtTime() {} };
  const gain = { gain: param, connect() {} };
  class TestAudioContext {
    state = 'suspended';
    currentTime = 0;
    async resume() { this.state = 'running'; }
    createGain() { return gain; }
    createOscillator() {
      return { frequency: param, connect: () => gain, start: () => { played++; }, stop() {} };
    }
  }
  return withDOM(root => {
    const toaster = createToaster(root);
    toaster.show('Butuh izin', { turnRequest: true });
    expect(played).toBe(0);
    expect(find(root, 'toast').hidden).toBe(false);
    document.dispatchEvent(new Event('click'));
    toaster.show('Selesai');
    expect(played).toBe(0);
    toaster.show('Butuh izin', { turnRequest: true });
    expect(played).toBe(1);
    toaster.hide();
  }, { AudioContext: TestAudioContext });
});
