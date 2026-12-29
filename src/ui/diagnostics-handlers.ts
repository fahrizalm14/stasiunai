import { collectDiagnostics } from '../core/diagnostics/collect.js';
import type { Platform } from '../platform/contract.js';
import type { DiagnosticsSettingsHandlers } from './settings-diagnostics.js';

/** Bind the Diagnostics page to the platform that is open at the time of each call. */
export function createDiagnosticsHandlers(getPlatform: () => Platform | null): DiagnosticsSettingsHandlers {
  function ready(): Platform {
    const platform = getPlatform();
    if (!platform) throw new Error('Platform belum siap.');
    return platform;
  }
  return {
    collect: async () => collectDiagnostics(ready()),
    async openLogFolder(folder) {
      const platform = ready();
      await platform.fs.mkdirp(folder);
      await platform.app.openPath(folder);
    },
    async saveReport(report) {
      const platform = ready();
      const folder = `${await platform.fs.home()}/.stasiunai/reports`;
      await platform.fs.mkdirp(folder);
      const name = `diagnostik-${new Date().toISOString().replace(/[:.]/g, '-')}.txt`;
      await platform.fs.writeText(`${folder}/${name}`, report);
      return `~/.stasiunai/reports/${name}`;
    },
  };
}
