import { approveCleanup, previewCleanup } from '../core/artifact-retention.js';
import { measureStorage } from '../core/storage-usage.js';
import type { openStore } from '../core/store/repo.js';
import type { WorkspaceFiles } from '../core/workspace-files.js';
import type { Platform } from '../platform/contract.js';
import type { StorageSettingsHandlers } from './settings-storage.js';

type Repo = Awaited<ReturnType<typeof openStore>>;

export interface StorageSource {
  getRepo(): Repo | null;
  getWorkspace(): WorkspaceFiles | null;
}

/** Bind the storage page to the platform and store that are open at the time of each call. */
export function createStorageHandlers(getPlatform: () => Platform | null, source: StorageSource): StorageSettingsHandlers {
  function ready() {
    const platform = getPlatform();
    const repo = source.getRepo();
    const workspace = source.getWorkspace();
    if (!platform || !repo || !workspace) throw new Error('Penyimpanan belum siap.');
    return { platform, repo, workspace };
  }
  return {
    measureStorage: async () => measureStorage(ready().platform),
    previewCleanup: async () => { const { platform, repo } = ready(); return previewCleanup(platform, repo); },
    async runCleanup() {
      const { repo, workspace } = ready();
      await approveCleanup(repo);
      await workspace.retryCleanup();
    },
    async clearBrowserData() {
      const browser = getPlatform()?.browser;
      if (!browser) throw new Error('Browser native tidak tersedia.');
      await browser.clearData();
    },
  };
}
