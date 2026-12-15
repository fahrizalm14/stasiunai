// Wires the three memory scopes, handoff and extraction to the live platform and store.
// Memory reaches agents only through the first message of a new session (never through
// agent rules files), as a byte-stable prefix: Global, then Project, then Session notes.

import { createHandoffService } from '../core/handoff.js';
import { createExtractor } from '../core/memory/extract.js';
import { estimateTokens } from '../core/memory/limits.js';
import { composeContext, sessionLines, UPDATE_TITLE } from '../core/memory/prefix.js';
import { createMemoryScopes } from '../core/memory/scopes.js';
import { cleanLegacyBlocks, ensureProjectLink } from '../core/memory/sync.js';
import { createInternalTask, INTERNAL_TASK_SETTING } from './internal-task.js';

const MARK_PREFIX = 'memoryMark:';
const SNAPSHOT_PREFIX = 'memorySnapshot:';
const DELIVERED_PREFIX = 'memoryDelivered:';
export const AUTO_EXTRACT_SETTING = 'memory.autoExtract';

/**
 * @param {{
 *   getPlatform: () => import('../platform/contract.js').Platform | null,
 *   getRepo: () => any,
 *   isDemo?: () => boolean,
 *   root?: string,
 * }} deps `root` overrides ~/.stasiunai (tests).
 */
export function createMemoryServices({ getPlatform, getRepo, isDemo = () => false, root }) {
  /** @type {null | ReturnType<typeof build>} */
  let built = null;
  let builtFor = null;
  const extractions = new Map();

  function build(platform, repo) {
    const scopes = createMemoryScopes(platform, { root, repo });
    const runTask = createInternalTask({
      getPlatform, isDemo,
      getConfig: async () => (await repo.getSetting(INTERNAL_TASK_SETTING, null)) ?? undefined,
    });
    /** Frozen at session start: later edits apply to the next session (or via applyNow). */
    async function memoryContext(conversationId, projectId) {
      const stable = await scopes.stablePrefix(projectId);
      const rows = await repo.listSessionMemories(conversationId);
      await repo.setSetting(`${SNAPSHOT_PREFIX}${conversationId}`, stable.text);
      await repo.setSetting(`${DELIVERED_PREFIX}${conversationId}`, rows.at(-1)?.seq ?? 0);
      return composeContext(stable.text, rows);
    }
    const handoff = createHandoffService({ store: repo, memoryContext, runTask });
    const extractor = createExtractor({
      scopes, runTask,
      getMark: async id => repo.getSetting(`${MARK_PREFIX}${id}`, null),
      setMark: (id, mark) => repo.setSetting(`${MARK_PREFIX}${id}`, mark),
    });
    return { platform, scopes, handoff, extractor, repo };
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

  /** Updates the user pushed with applyNow() that the running session has not seen yet. */
  async function pendingUpdates(parts, conversationId) {
    const delivered = Number(await parts.repo.getSetting(`${DELIVERED_PREFIX}${conversationId}`, 0)) || 0;
    const rows = await parts.repo.listSessionMemories(conversationId);
    const fresh = rows.filter(row => row.kind === 'apply' && row.seq > delivered);
    if (!fresh.length) return '';
    await parts.repo.setSetting(`${DELIVERED_PREFIX}${conversationId}`, rows.at(-1).seq);
    return fresh.map(row => row.text).join('\n\n');
  }

  return {
    services,

    /** Used by chat turns: memory + summary for the first message of a new session. */
    async prepareContext(input) {
      const parts = services();
      if (!parts) return { prompt: input.prompt, resume: true, handoff: null };
      const prepared = await parts.handoff.prepare(input);
      if (prepared.resume) {
        const update = await pendingUpdates(parts, input.conversationId).catch(() => '');
        if (update) prepared.prompt = `${update}\n\n---\n${prepared.prompt}`;
      } else if (!isDemo() && input.projectId && input.toAgent === 'claude') {
        await ensureProjectLink(parts.platform, input.cwd).catch(() => {});
      }
      return prepared;
    },

    /**
     * "Terapkan sekarang": append one note with what changed since the session's snapshot.
     * Nothing earlier in the session is rewritten; the note rides on the next user message.
     * @param {{ id: string, projectId?: string|null }} conversation
     */
    async applyNow(conversation) {
      const parts = services();
      if (!parts) return { applied: false, reason: 'unavailable' };
      const snapshot = await parts.repo.getSetting(`${SNAPSHOT_PREFIX}${conversation.id}`, null);
      if (snapshot === null) return { applied: false, reason: 'no-session' };
      const stable = (await parts.scopes.stablePrefix(conversation.projectId)).text;
      const rows = await parts.repo.listSessionMemories(conversation.id);
      const delivered = Number(await parts.repo.getSetting(`${DELIVERED_PREFIX}${conversation.id}`, 0)) || 0;
      const before = sessionLines(rows.filter(row => row.seq <= delivered)).length;
      const notes = sessionLines(rows).slice(before);
      const pieces = [stable !== snapshot ? stable : '', notes.join('\n')].filter(Boolean);
      if (!pieces.length) return { applied: false, reason: 'unchanged' };
      await parts.repo.addSessionMemory({
        conversationId: conversation.id, kind: 'apply', text: `${UPDATE_TITLE}\n${pieces.join('\n\n')}`,
      });
      await parts.repo.setSetting(`${SNAPSHOT_PREFIX}${conversation.id}`, stable);
      return { applied: true };
    },

    /** Estimated tokens a new session of this conversation would receive (label as "perkiraan"). */
    async estimate(conversation) {
      const parts = services();
      if (!parts) return 0;
      const stable = (await parts.scopes.stablePrefix(conversation?.projectId)).text;
      const rows = conversation?.persisted ? await parts.repo.listSessionMemories(conversation.id) : [];
      return estimateTokens(composeContext(stable, rows));
    },

    async isAutoExtractOn() {
      return (await services()?.repo.getSetting(AUTO_EXTRACT_SETTING, false)) === true;
    },

    /** @param {boolean} on */
    async setAutoExtract(on) {
      await services()?.repo.setSetting(AUTO_EXTRACT_SETTING, Boolean(on));
    },

    /** User-confirmed removal of blocks older versions wrote into agent rules files. */
    async cleanLegacy() {
      const parts = services();
      return parts ? cleanLegacyBlocks(parts.platform) : [];
    },

    /** Extract pending session memories from a finished conversation (only when switched on). */
    async extractFrom(conversation) {
      const parts = services();
      if (!parts || !conversation.persisted) return { saved: [], skipped: 'unavailable' };
      if (!(await this.isAutoExtractOn())) return { saved: [], skipped: 'disabled' };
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
