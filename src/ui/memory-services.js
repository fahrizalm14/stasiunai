// Wires memory, shared-rules sync, handoff and extraction to the live platform and store.

import { createHandoffService } from '../core/handoff.js';
import { createExtractor } from '../core/memory/extract.js';
import { createMemoryScopes } from '../core/memory/scopes.js';
import { createMemorySync } from '../core/memory/sync.js';
import { createInternalTask, INTERNAL_TASK_SETTING } from './internal-task.js';

const MARK_PREFIX = 'memoryMark:';

/**
 * @param {{
 *   getPlatform: () => import('../platform/contract.js').Platform | null,
 *   getRepo: () => any,
 *   isDemo?: () => boolean,
 * }} deps
 */
export function createMemoryServices({ getPlatform, getRepo, isDemo = () => false }) {
  /** @type {null | ReturnType<typeof build>} */
  let built = null;
  let builtFor = null;
  const extractions = new Map();

  function build(platform, repo) {
    const scopes = createMemoryScopes(platform);
    const sync = createMemorySync(platform, { memory: scopes.global });
    const runTask = createInternalTask({
      getPlatform, isDemo,
      getConfig: async () => (await repo.getSetting(INTERNAL_TASK_SETTING, null)) ?? undefined,
    });
    const handoff = createHandoffService({ store: repo, scopes, runTask });
    const extractor = createExtractor({
      scopes, sync, runTask,
      getMark: async id => repo.getSetting(`${MARK_PREFIX}${id}`, null),
      setMark: (id, mark) => repo.setSetting(`${MARK_PREFIX}${id}`, mark),
    });
    return { scopes, sync, handoff, extractor, repo };
  }

  /** @returns {ReturnType<typeof build> | null} */
  function services() {
    const platform = getPlatform();
    const repo = getRepo();
    if (!platform || !repo) return null;
    if (!built || builtFor?.platform !== platform || builtFor?.repo !== repo) {
      built = build(platform, repo);
      builtFor = { platform, repo };
    }
    return built;
  }

  return {
    services,

    /** Used by chat turns: summary/context for the first message of a new session. */
    async prepareContext(input) {
      const parts = services();
      if (!parts) return { prompt: input.prompt, resume: true, handoff: null };
      const prepared = await parts.handoff.prepare(input);
      // Only touch shared rules files when a fresh session begins, so live prompt caches stay valid.
      if (!prepared.resume && !isDemo()) {
        await parts.sync.flush().catch(() => {});
        if (input.projectId && input.toAgent === 'claude') {
          await parts.sync.ensureProjectLink(input.cwd).catch(() => {});
        }
      }
      return prepared;
    },

    /** Save a message as a memory without spending model tokens (name/description derived locally). */
    async remember(text, { projectId = null } = {}) {
      const parts = services();
      const clean = String(text ?? '').replace(/\s+/g, ' ').trim();
      if (!parts || !clean) return null;
      let hash = 0;
      for (const ch of clean) hash = (hash * 31 + ch.codePointAt(0)) >>> 0;
      const slug = clean.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32).replace(/-+$/, '') || 'catatan';
      const scope = projectId ? 'project' : 'global';
      const store = projectId ? parts.scopes.project(projectId) : parts.scopes.global;
      const result = await store.put({ name: `${slug}-${hash.toString(36).slice(0, 4)}`, type: projectId ? 'project' : 'user', description: clean.slice(0, 140), body: clean.slice(0, 1500) });
      if (scope === 'global' && result.action !== 'unchanged') parts.sync.markDirty();
      return { ...result, scope };
    },

    /** Revert saved results from remember() or extractFrom(). */
    async undoSaved(saved, projectId = null) {
      const parts = services();
      if (!parts) return;
      for (const result of saved) {
        const store = result.scope === 'project' && projectId ? parts.scopes.project(projectId) : parts.scopes.global;
        await store.undo(result);
        if (result.scope !== 'project') parts.sync.markDirty();
      }
    },

    markGlobalChanged() { services()?.sync.markDirty(); },

    /** Extract memories from a finished conversation; returns saved results (with undo info). */
    async extractFrom(conversation) {
      const parts = services();
      if (!parts || !conversation.persisted) return { saved: [], skipped: 'unavailable' };
      const { id, projectId } = conversation;
      if (extractions.has(id)) return { saved: [], skipped: 'running' };
      const extraction = (async () => {
        const messages = await parts.repo.listMessages(id);
        const settled = messages.at(-1)?.status === 'streaming' ? messages.slice(0, -2) : messages;
        return parts.extractor.run(id, settled, { projectId });
      })();
      extractions.set(id, extraction);
      try { return await extraction; } finally { extractions.delete(id); }
    },
  };
}
