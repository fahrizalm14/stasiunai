import { expect, test } from 'bun:test';
import { createOpeningScreen, openingStep } from '../../src/ui/opening-screen.js';
import { createStore } from '../../src/ui/state.js';
import { withDOM } from './dom-fixture.js';

test('the opening screen names each step and leaves once, when the app can be used', () => withDOM(root => {
  const { state } = createStore();
  const composer = document.createElement('footer');
  composer.inert = false;
  root.append(composer);
  const screen = createOpeningScreen(root);
  const text = () => root.querySelector('.opening-screen-status')?.textContent;

  screen.render(state);
  expect(text()).toBe('Menyiapkan StasiunAI…');
  expect(composer.inert).toBe(true);
  state.platformMode = 'tauri';
  state.storageOpening = true;
  screen.render(state);
  expect(text()).toBe('Membuka riwayat percakapan…');
  state.storageOpening = false;
  state.restoringQueue = true;
  screen.render(state);
  expect(text()).toBe('Memulihkan sesi…');
  expect(screen.isOpen()).toBe(true);

  state.restoringQueue = false;
  screen.render(state);
  expect(root.querySelector('.opening-screen')).toBeNull();
  expect(composer.inert).toBe(false);
  // "Coba lagi" opens the storage again without covering the chat.
  state.storageOpening = true;
  screen.render(state);
  expect(root.querySelector('.opening-screen')).toBeNull();
}));

test('a platform or storage failure does not keep the screen open', () => {
  const { state } = createStore();
  expect(openingStep({ ...state, platformMode: 'unavailable' })).toBe('');
  expect(openingStep({ ...state, platformMode: 'tauri' })).toBe('');
});

test('the Tauri app also waits for the model lists', () => {
  const { state } = createStore();
  expect(openingStep({ ...state, platformMode: 'tauri', preloadingModels: true, storageOpening: true })).toBe('Membuka riwayat percakapan…');
  expect(openingStep({ ...state, platformMode: 'tauri', preloadingModels: true })).toBe('Memuat daftar model…');
});
