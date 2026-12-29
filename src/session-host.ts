// Hidden page of the Tauri app that owns agent turns, so they survive a reload of the visible page.
import { captureGlobalErrors } from './core/log/events.js';
import { appLog, errorFields } from './core/log/logger.js';
import { serveRelaySessions } from './platform/relay-sessions.js';
import { createSessionHost } from './platform/session-host.js';
import { createTauriPlatform, createTauriRelay, isTauri } from './platform/tauri.js';

if (isTauri()) {
  const platform = createTauriPlatform();
  captureGlobalErrors(window);
  // Its own files, so this page and the visible one never rotate the same log.
  void appLog.attach(platform, 'host');
  void serveRelaySessions(createTauriRelay(), createSessionHost({ platform }))
    .catch(error => {
      appLog.error('app', 'session-host-failed', errorFields(error));
      console.error('Host sesi StasiunAI gagal dimulai.');
    });
}
