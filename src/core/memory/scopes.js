// Two memory scopes: global (synced to every agent's rules file) and per-project
// (kept inside ~/.stasiunai, injected only into the first message of a new session).

import { createMemoryStore } from './store.js';

const PROJECT_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
export const PROJECT_INDEX_MAX_BYTES = 3000;

/**
 * @param {import('../../platform/contract.js').Platform} platform
 * @param {{ root?: string }} [options] Absolute ~/.stasiunai folder; defaults to the real one.
 */
export function createMemoryScopes(platform, options = {}) {
  const memoryDir = async () => `${options.root ?? `${await platform.fs.home()}/.stasiunai`}/memory`;
  const global = createMemoryStore(platform, { dir: memoryDir });
  const cache = new Map();

  return {
    global,

    /** @param {string} projectId */
    project(projectId) {
      if (!PROJECT_ID_RE.test(String(projectId))) throw new Error('ID proyek tidak valid untuk memori.');
      let store = cache.get(projectId);
      if (!store) {
        store = createMemoryStore(platform, {
          dir: async () => `${await memoryDir()}/projects/${projectId}`,
          header: `Memori proyek (baca file di ~/.stasiunai/memory/projects/${projectId}/<nama>.md bila relevan):`,
          maxIndexBytes: PROJECT_INDEX_MAX_BYTES,
        });
        cache.set(projectId, store);
      }
      return store;
    },

    /**
     * Index text to prepend to the first message of a NEW session ('' when nothing to add).
     * @param {string|null|undefined} projectId
     */
    async firstMessageContext(projectId) {
      if (!projectId) return '';
      return (await this.project(projectId).index()).trim();
    },
  };
}
