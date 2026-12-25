// Replaces src/startup.js in the prototype bundle (see build.js).
import { createTauriPlatform } from './tauri-platform.js';
import { runGate } from './gate.js';

export async function detectPlatform({ activate }) {
  const { invoke } = /** @type {any} */ (window).__TAURI__.core;
  requestAnimationFrame(() => setTimeout(() => void invoke('gate_mark', { name: 'shell-painted' })));
  const platform = createTauriPlatform();
  await activate('desktop', platform);
  await invoke('gate_mark', { name: 'ready' });
  await runGate(platform);
}
