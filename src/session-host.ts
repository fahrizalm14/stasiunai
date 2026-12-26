// Hidden page of the Tauri app that owns agent turns, so they survive a reload of the visible page.
import { serveRelaySessions } from './platform/relay-sessions.js';
import { createSessionHost } from './platform/session-host.js';
import { createTauriPlatform, createTauriRelay, isTauri } from './platform/tauri.js';

if (isTauri()) {
  void serveRelaySessions(createTauriRelay(), createSessionHost({ platform: createTauriPlatform() }))
    .catch(() => console.error('Host sesi StasiunAI gagal dimulai.'));
}
