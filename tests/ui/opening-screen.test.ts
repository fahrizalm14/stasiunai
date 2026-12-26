import { expect, test } from 'bun:test';
import { createOpeningScreen, openingStep } from '../../src/ui/opening-screen.js';
import { createStore } from '../../src/ui/state.js';
import { requireElement, withDOM } from './dom-fixture.js';

test('the opening screen names each step and leaves once, when the app can be used', () => withDOM(root => {
  const { state } = createStore();
  const composer = document.createElement('footer');
  composer.inert = false;
  root.append(composer);
  const screen = createOpeningScreen(root, { recheck: async () => {} });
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

test('with no CLI installed the opening screen shows the install guide; Periksa lagi rechecks and Lanjut opens the history', () => withDOM(async root => {
  const { state } = createStore();
  state.platformMode = 'tauri';
  const composer = document.createElement('footer');
  composer.inert = false;
  root.append(composer);
  let rechecks = 0;
  const screen = createOpeningScreen(root, { recheck: async () => { rechecks += 1; } });
  state.missingClis = { claude: true, codex: true, agy: true };
  screen.render(state);

  const guide = requireElement(root, '.opening-screen-guide');
  expect(guide.hidden).toBe(false);
  expect(guide.textContent).toContain('curl -fsSL https://claude.ai/install.sh | bash');
  expect(guide.textContent).toContain('npm install -g @openai/codex');
  expect(guide.textContent).toContain('curl -fsSL https://antigravity.google/cli/install.sh | bash');
  expect(root.querySelector('.opening-screen-status')?.textContent).toBe('');

  requireElement(root, '.btn-primary').dispatchEvent(new Event('click'));
  await Promise.resolve();
  expect(rechecks).toBe(1);

  requireElement(root, '.btn-secondary').dispatchEvent(new Event('click'));
  expect(root.querySelector('.opening-screen')).toBeNull();
  expect(composer.inert).toBe(false);
}));

test('the install guide leaves by itself once a CLI is found', () => withDOM(root => {
  const { state } = createStore();
  state.platformMode = 'tauri';
  const screen = createOpeningScreen(root, { recheck: async () => {} });
  state.missingClis = { claude: true, codex: true, agy: true };
  screen.render(state);
  expect(root.querySelector('.opening-screen')).not.toBeNull();

  state.missingClis = { claude: false, codex: true, agy: true };
  screen.render(state);
  expect(root.querySelector('.opening-screen')).toBeNull();
  expect(screen.isOpen()).toBe(false);
}));
