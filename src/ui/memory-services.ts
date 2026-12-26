// Wires the three memory scopes, handoff and extraction to the live platform and store.
// New sessions receive a stable memory prefix. Explicit updates and new app
// instruction versions are delivered through later messages when needed.

import { closeWarmProcesses } from '../core/agents/warm-pool.js';
import { COMPACT_PREAMBLE, COMPACT_TAIL_MESSAGES, createHandoffService } from '../core/handoff.js';
import { createExtractor } from '../core/memory/extract.js';
import { applyMemoryAction, prepareMemoryAction } from '../core/memory/chat-actions.js';
import { contextData } from '../core/memory/secrets.js';
import { estimateTokens } from '../core/memory/limits.js';
import {
  APP_INSTRUCTION_VERSION, APP_NOTE, composeContext, diffStablePrefix, sessionLines, UPDATE_TITLE,
} from '../core/memory/prefix.js';
import { createMemoryScopes } from '../core/memory/scopes.js';
import { cleanLegacyBlocks, ensureProjectLink } from '../core/memory/sync.js';
import { createInternalTask, INTERNAL_TASK_SETTING } from './internal-task.js';
import { createUsageLedger, summarizeUsage } from '../core/usage-ledger.js';
import { buildWorktreeContext } from '../core/worktree-context.js';

const MARK_PREFIX = 'memoryMark:';
const SNAPSHOT_PREFIX = 'memorySnapshot:';
const DELIVERED_PREFIX = 'memoryDelivered:';
const COMPACT_PREFIX = 'compactContext:';
const USAGE_LEDGER_SETTING = 'internalUsageLedger:v1';
const loadedLedgers = new WeakSet();
export const EXTRACT_MODE_SETTING = 'memory.extractMode';
const LEGACY_AUTO_EXTRACT_SETTING = 'memory.autoExtract';
export const EXTRACT_MODES = ['off', 'suggest', 'auto'];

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
  const usage = createUsageLedger();

  async function hydrateUsageLedger(repo) {
    if (!repo || typeof repo.getSetting !== 'function' || loadedLedgers.has(repo)) return;
    loadedLedgers.add(repo);
    try {
      const saved = await repo.getSetting(USAGE_LEDGER_SETTING, null);
      if (!Array.isArray(saved) || !saved.length) return;
      const inFlight = usage.list();
      usage.replace([...saved, ...inFlight]);
    } catch { /* A missing usage ledger only hides prior internal-task totals. */ }
  }

  async function persistUsageLedger(repo) {
    if (!repo || typeof repo.setSetting !== 'function') return;
    try {
      await repo.setSetting(USAGE_LEDGER_SETTING, usage.list());
    } catch { /* Persisting internal-task usage is best-effort. */ }
  }

  function build(platform, repo) {
    void hydrateUsageLedger(repo);
    const scopes = createMemoryScopes(platform, { root, repo });
    const runTask = createInternalTask({
      getPlatform, isDemo,
      getConfig: async () => (await repo.getSetting(INTERNAL_TASK_SETTING, null)) ?? undefined,
      onRecord: record => {
        usage.add(record);
        void persistUsageLedger(repo);
      },
    });
    const handoff = createHandoffService({ store: repo, runTask });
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

  return {
    services,

    async prepareMemoryAction(conversation, request) {
      const parts = services();
      if (!parts) throw new Error('Penyimpanan memori belum siap.');
      const action = await prepareMemoryAction(parts.scopes, conversation, request);
      return { ...action, ...(action.scope === 'project' ? { projectId: conversation.projectId } : {}) };
    },

    async resolveMemoryAction(conversation, messageId, approve) {
      const parts = services();
      if (!parts) throw new Error('Penyimpanan memori belum siap.');
      const { repo, scopes } = parts;
      const change = (from, to) => repo.setMemoryActionStatus(conversation.id, messageId, from, to);
      const action = await change('pending', approve ? 'applying' : 'dismissed');
      if (!action) throw new Error('Permintaan ini sudah ditangani.');
      if (!approve) return action;
      try {
        if (action.scope === 'project' && action.projectId !== conversation.projectId) {
          throw new Error('Proyek chat telah berubah. Buat permintaan baru.');
        }
        await applyMemoryAction(scopes, conversation, action);
      } catch (error) {
        await change('applying', 'failed');
        throw error;
      }
      const settled = await change('applying', 'applied');
      await this.applyNow(conversation).catch(() => {});
      return settled ?? { ...action, status: 'applied' };
    },

    /** Totals for internal tasks (handoff, compaction, extraction) in this conversation, this app run. */
    internalUsage(conversationId) {
      return summarizeUsage(usage.list(conversationId));
    },

    /** An acknowledgement is written only after the provider completes the turn. */
    async prepareContext(input) {
      const { signal } = input;
      signal?.throwIfAborted();
      const parts = services();
      if (!parts) {
        const note = buildWorktreeContext({ worktree: input.worktree });
        const prefix = [APP_NOTE, note].filter(Boolean).join('\n\n');
        return { prompt: `${prefix}\n\n---\n${input.prompt}`, resume: false, handoff: null };
      }
      const { repo, scopes } = parts;
      const { conversationId, toAgent, projectId } = input;
      let worktreeNote = '';
      if (input.worktree?.path && input.worktree?.repo) {
        let setupCommand = null;
        if (projectId) {
          try {
            setupCommand = (await repo.getProject?.(projectId))?.setupCommand ?? null;
          } catch { /* Missing project metadata keeps the note without setup info. */ }
        }
        worktreeNote = buildWorktreeContext({ worktree: input.worktree, setupCommand });
      }
      const rows = await repo.listSessionMemories(conversationId);
      let snapshot = '';
      let delivered = 0;

      const compactKey = `${COMPACT_PREFIX}${conversationId}:${toAgent}`;
      const pendingCompact = await repo.getSetting(compactKey, null);
      if (pendingCompact?.pending && pendingCompact.summary) {
        snapshot = (await scopes.stablePrefix(projectId, { includeAppNote: false })).text;
        signal?.throwIfAborted();
        delivered = rows.at(-1)?.seq ?? 0;
        const memory = composeContext(snapshot, rows);
        const partsList = [
          APP_NOTE,
          worktreeNote,
          memory && contextData('memori tersimpan', memory),
          `${COMPACT_PREAMBLE}\n${contextData('pemadatan', pendingCompact.summary)}`,
          input.prompt,
        ].filter(Boolean);
        return {
          prompt: partsList.join('\n\n---\n'),
          resume: false,
          resetSession: true,
          handoff: null,
          async acknowledge(sessionId) {
            if (!sessionId) return;
            await repo.saveAgentContext({
              conversationId, agent: toAgent, sessionId, instructionVersion: APP_INSTRUCTION_VERSION, snapshot, delivered,
            });
            await repo.acknowledgeCompaction(conversationId, toAgent, pendingCompact);
          },
        };
      }

      const prepared = await parts.handoff.prepare({
        ...input,
        async contextForTurn() {
          snapshot = (await scopes.stablePrefix(projectId, { includeAppNote: false })).text;
          delivered = rows.at(-1)?.seq ?? 0;
          const memory = composeContext(snapshot, rows);
          return memory ? contextData('memori tersimpan', memory) : '';
        },
      });
      signal?.throwIfAborted();

      let update = '';
      if (prepared.resume) {
        const previousSession = input.sessionId ?? (await repo.getLastAgentSession(conversationId, toAgent))?.sessionId;
        const context = previousSession ? await repo.getAgentContext(conversationId, toAgent, previousSession) : null;
        snapshot = context?.snapshot ?? await repo.getSetting(`${SNAPSHOT_PREFIX}${conversationId}`, '');
        delivered = context?.delivered ?? Number(await repo.getSetting(`${DELIVERED_PREFIX}${conversationId}`, 0));
        const latest = rows.findLast(row => row.kind === 'apply' && row.seq > delivered);
        if (latest) {
          const targetSnapshot = latest.memorySnapshot ?? snapshot;
          const before = sessionLines(rows.filter(row => row.seq <= delivered)).length;
          const notes = sessionLines(rows.filter(row => row.seq <= latest.seq)).slice(before);
          const delta = [diffStablePrefix(snapshot, targetSnapshot), ...notes].filter(Boolean);
          if (delta.length) update = `${UPDATE_TITLE}\n${contextData('pembaruan memori', delta.join('\n'))}`;
          delivered = latest.seq;
          snapshot = targetSnapshot;
        }
        if (context?.instructionVersion !== APP_INSTRUCTION_VERSION) {
          update = [APP_NOTE, update].filter(Boolean).join('\n\n');
        }
      } else {
        if (!isDemo() && projectId && toAgent === 'claude') {
          await ensureProjectLink(parts.platform, input.cwd).catch(() => {});
        }
        update = [APP_NOTE, worktreeNote].filter(Boolean).join('\n\n');
      }

      if (update) prepared.prompt = `${update}\n\n---\n${prepared.prompt}`;
      return {
        ...prepared,
        async acknowledge(sessionId) {
          if (!sessionId) return;
          await repo.saveAgentContext({
            conversationId, agent: toAgent, sessionId, instructionVersion: APP_INSTRUCTION_VERSION, snapshot, delivered,
          });
        },
      };
    },

    /** Queue memory edits for existing CLI sessions. Each session has its own delivery cursor. */
    async applyNow(conversation) {
      const parts = services();
      if (!parts) return { applied: false, reason: 'unavailable' };
      const { id, projectId, sessions } = conversation;
      const registered = await parts.repo.listLatestAgentSessions(id);
      const targets = new Map(registered.map(row => [row.agent, row.sessionId]));
      for (const [agent, sessionId] of Object.entries(sessions ?? {})) {
        if (sessionId && !targets.has(agent)) targets.set(agent, sessionId);
      }
      if (!targets.size) return { applied: false, reason: 'no-session' };
      const stable = (await parts.scopes.stablePrefix(projectId, { includeAppNote: false })).text;
      const rows = await parts.repo.listSessionMemories(id);
      const lastApply = rows.findLast(row => row.kind === 'apply');
      const legacySnapshot = await parts.repo.getSetting(`${SNAPSHOT_PREFIX}${id}`, '');
      const legacyDelivered = Number(await parts.repo.getSetting(`${DELIVERED_PREFIX}${id}`, 0));
      const contexts = await Promise.all([...targets].map(([agent, sessionId]) =>
        parts.repo.getAgentContext(id, agent, sessionId)));
      const lineCount = sessionLines(rows).length;
      const changed = contexts.some(context => {
        const delivered = context?.delivered ?? legacyDelivered;
        const queued = lastApply && lastApply.seq > delivered;
        const snapshot = (queued ? lastApply.memorySnapshot : context?.snapshot) ?? legacySnapshot;
        const cursor = queued ? lastApply.seq : delivered;
        return snapshot !== stable || lineCount > sessionLines(rows.filter(row => row.seq <= cursor)).length;
      });
      if (!changed) return { applied: false, reason: 'unchanged' };
      await parts.repo.addSessionMemory({
        conversationId: id, kind: 'apply', memorySnapshot: stable, text: UPDATE_TITLE,
      });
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

    /** @returns {Promise<'off'|'suggest'|'auto'>} The old on/off switch reads as 'suggest'. */
    async getExtractMode() {
      const repo = services()?.repo;
      if (!repo) return 'off';
      const mode = await repo.getSetting(EXTRACT_MODE_SETTING, null);
      if (EXTRACT_MODES.includes(mode)) return mode;
      return (await repo.getSetting(LEGACY_AUTO_EXTRACT_SETTING, false)) === true ? 'suggest' : 'off';
    },

    /** @param {string} mode */
    async setExtractMode(mode) {
      if (!EXTRACT_MODES.includes(mode)) throw new Error('Mode memori tidak dikenal.');
      await services()?.repo.setSetting(EXTRACT_MODE_SETTING, mode);
    },

    /** User-confirmed removal of blocks older versions wrote into agent rules files. */
    async cleanLegacy() {
      const parts = services();
      return parts ? cleanLegacyBlocks(parts.platform) : [];
    },

    /**
     * Undo memories saved by an automatic extraction.
     * @param {{ scope: 'session'|'project'|'global', row?: any, projectId?: string|null, conversationId?: string }[]} saved
     */
    async undoSaved(saved) {
      const parts = services();
      if (!parts) return;
      for (const result of [...saved].reverse()) {
        if (result.scope === 'session') {
          await parts.repo.removeSessionFactIfUnchanged(result.conversationId, result.row.id, result.row.text);
        }
        // Only session items are saved by extraction; these casts keep the saved-item shape out of the store types.
        else if (result.scope === 'project') await parts.scopes.project(result.projectId).undo(/** @type {any} */ (result));
        else await parts.scopes.global.undo(/** @type {any} */ (result));
      }
    },

    /** Wait for an in-flight save before removing a conversation and its metadata. */
    async cancelExtraction(id) {
      const pending = extractions.get(id);
      pending?.controller.abort();
      await pending?.work.catch(() => {});
    },

    /**
     * Compact the active agent session: rolling summary + structured state + last 5 messages,
     * then clear the live sessionId so the next turn starts fresh with the compacted packet.
     */
    /** @param {any} conversation @param {{tailCount?: number, signal?: AbortSignal, onProgress?: any}} [options] */
    async compactConversation(conversation, { tailCount = COMPACT_TAIL_MESSAGES, signal, onProgress } = {}) {
      signal?.throwIfAborted();
      const parts = services();
      // Check before summarizing: a busy or deleted chat must not pay for a summary it cannot keep.
      if (!parts || !conversation?.persisted || conversation.running || conversation.deleting) return null;
      const agent = conversation.activeAgent;
      const compactKey = `${COMPACT_PREFIX}${conversation.id}:${agent}`;
      const previous = await parts.repo.getSetting(compactKey, null);
      const result = await parts.handoff.compact({
        conversationId: conversation.id,
        previousSummary: previous?.body ?? '',
        previousUptoId: previous?.uptoMessageId ?? null,
        cwd: conversation.cwd || '',
        tailCount, signal, onProgress,
      });
      signal?.throwIfAborted();
      if (!result || conversation.running || conversation.deleting) return null;
      const stored = await parts.repo.saveCompaction(conversation.id, agent, {
        summary: result.summary,
        body: result.body,
        uptoMessageId: result.uptoMessageId,
        lastMessageId: result.lastMessageId,
        tailCount: result.tailCount,
        pending: true,
        createdAt: Date.now(),
      });
      if (!stored) return null;
      const oldSessionId = conversation.sessions?.[agent];
      if (oldSessionId) closeWarmProcesses(parts.platform, entry => entry.sessionId === oldSessionId);
      if (conversation.sessions) delete conversation.sessions[agent];
      return result;
    },

    /** Extract memories only while the conversation remains available. */
    async extractFrom(conversation) {
      const parts = services();
      if (!parts || !conversation.persisted || conversation.deleting) return { saved: [], skipped: 'unavailable' };
      const { id, projectId } = conversation;
      if (extractions.has(id)) return { saved: [], skipped: 'running' };
      const controller = new AbortController();
      const work = (async () => {
        const mode = await this.getExtractMode();
        if (mode === 'off' || controller.signal.aborted) return { saved: [], skipped: 'disabled' };
        const messages = await parts.repo.listMessages(id);
        if (controller.signal.aborted) return { saved: [], skipped: 'cancelled' };
        const settled = messages.at(-1)?.status === 'streaming' ? messages.slice(0, -2) : messages;
        return parts.extractor.run(id, settled, { projectId, mode, signal: controller.signal });
      })();
      extractions.set(id, { controller, work });
      try { return await work; } finally { extractions.delete(id); }
    },
  };
}
