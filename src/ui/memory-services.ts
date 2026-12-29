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
import type { Platform } from '../platform/contract.js';
import type { MemoryConversation } from '../core/memory/chat-actions.js';
import type { ProgressListener } from '../core/handoff.js';
import type { SessionMemoryRow } from '../core/store/session-memories.js';
import type { Worktree } from '../core/worktree.js';
import type { Conversation } from './state.js';

export type ExtractMode = 'off' | 'suggest' | 'auto';

const MARK_PREFIX = 'memoryMark:';
const SNAPSHOT_PREFIX = 'memorySnapshot:';
const DELIVERED_PREFIX = 'memoryDelivered:';
const COMPACT_PREFIX = 'compactContext:';
const USAGE_LEDGER_SETTING = 'internalUsageLedger:v1';
const loadedLedgers = new WeakSet<object>();
export const EXTRACT_MODE_SETTING = 'memory.extractMode';
export const APP_CONTEXT_SETTING = 'context.enabled';
const LEGACY_AUTO_EXTRACT_SETTING = 'memory.autoExtract';
export const EXTRACT_MODES: readonly ExtractMode[] = ['off', 'suggest', 'auto'];

function isExtractMode(value: unknown): value is ExtractMode {
  return typeof value === 'string' && EXTRACT_MODES.some(mode => mode === value);
}

// The store repo has multiple concrete implementations (SQLite, fake, test doubles).
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type MemoryRepo = any;

export interface MemoryServicesDeps {
  getPlatform: () => Platform | null;
  getRepo: () => MemoryRepo;
  isDemo?: () => boolean;
  /** Overrides ~/.stasiunai (tests). */
  root?: string;
}

export interface MemoryContextInput {
  conversationId: string;
  toAgent: string;
  fromAgent?: string;
  projectId?: string | null;
  cwd: string;
  prompt: string;
  sessionId?: string | null;
  worktree?: Worktree | null;
  signal?: AbortSignal;
}

export interface SavedMemoryEntry {
  scope: 'session' | 'project' | 'global';
  row?: { id: string; text: string };
  projectId?: string | null;
  conversationId?: string;
  [key: string]: unknown;
}

export interface MemoryConversationRef extends MemoryConversation {
  persisted?: boolean;
  running?: boolean;
  deleting?: boolean;
  activeAgent?: string;
  cwd?: string;
  sessions?: Record<string, string | undefined>;
}

/**
 * Create memory, handoff, compaction, and extraction services bound to the live platform and store.
 */
export function createMemoryServices({ getPlatform, getRepo, isDemo = () => false, root }: MemoryServicesDeps) {
  let built: ReturnType<typeof build> | null = null;
  let builtFor: { platform: Platform; repo: object } | null = null;
  const extractions = new Map<string, { controller: AbortController; work: Promise<unknown> }>();
  const usage = createUsageLedger();

  async function hydrateUsageLedger(repo: MemoryRepo) {
    if (!repo || typeof repo.getSetting !== 'function' || loadedLedgers.has(repo)) return;
    loadedLedgers.add(repo);
    try {
      const saved = await repo.getSetting(USAGE_LEDGER_SETTING, null);
      if (!Array.isArray(saved) || !saved.length) return;
      const inFlight = usage.list();
      usage.replace([...saved, ...inFlight]);
    } catch { /* A missing usage ledger only hides prior internal-task totals. */ }
  }

  async function persistUsageLedger(repo: MemoryRepo) {
    if (!repo || typeof repo.setSetting !== 'function') return;
    try {
      await repo.setSetting(USAGE_LEDGER_SETTING, usage.list());
    } catch { /* Persisting internal-task usage is best-effort. */ }
  }

  function build(platform: Platform, repo: MemoryRepo) {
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

  function services(): ReturnType<typeof build> | null {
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

    async prepareMemoryAction(conversation: MemoryConversationRef, request: Parameters<typeof prepareMemoryAction>[2]) {
      const parts = services();
      if (!parts) throw new Error('Penyimpanan memori belum siap.');
      const action = await prepareMemoryAction(parts.scopes, conversation, request);
      return { ...action, ...(action.scope === 'project' ? { projectId: conversation.projectId } : {}) };
    },

    async resolveMemoryAction(conversation: MemoryConversationRef, messageId: string, approve: boolean) {
      const parts = services();
      if (!parts) throw new Error('Penyimpanan memori belum siap.');
      const { repo, scopes } = parts;
      const change = (from: string, to: string) => repo.setMemoryActionStatus(conversation.id, messageId, from, to);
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
    internalUsage(conversationId: string) {
      return summarizeUsage(usage.list(conversationId));
    },

    /** An acknowledgement is written only after the provider completes the turn. */
    async prepareContext(input: MemoryContextInput) {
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
      const compactKey = `${COMPACT_PREFIX}${conversationId}:${toAgent}`;
      const pendingCompact = await repo.getSetting(compactKey, null);
      const historyOff = (await repo.getSetting(APP_CONTEXT_SETTING, true)) === false;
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
      const rows: SessionMemoryRow[] = await repo.listSessionMemories(conversationId);
      let snapshot = '';
      let delivered = 0;

      const compacted = Boolean(pendingCompact?.pending && pendingCompact.summary);
      if (historyOff || compacted) {
        if (historyOff && input.sessionId) {
          closeWarmProcesses(parts.platform, entry => entry.sessionId === input.sessionId && !entry.background.size);
        }
        if (historyOff && !isDemo() && projectId && toAgent === 'claude') {
          await ensureProjectLink(parts.platform, input.cwd).catch(() => {});
        }
        snapshot = (await scopes.stablePrefix(projectId, { includeAppNote: false })).text;
        signal?.throwIfAborted();
        delivered = rows.at(-1)?.seq ?? 0;
        const memory = composeContext(snapshot, rows);
        const partsList = [
          APP_NOTE,
          worktreeNote,
          memory && contextData('memori tersimpan', memory),
          // A summary is chat history too: with history off it stays pending until history is on again.
          !historyOff && `${COMPACT_PREAMBLE}\n${contextData('pemadatan', pendingCompact.summary)}`,
          input.prompt,
        ].filter(Boolean);
        return {
          prompt: partsList.join('\n\n---\n'),
          resume: false,
          resetSession: true,
          handoff: null,
          historyOff,
          async acknowledge(sessionId: string) {
            if (!sessionId) return;
            await repo.saveAgentContext({
              conversationId, agent: toAgent, sessionId, instructionVersion: APP_INSTRUCTION_VERSION, snapshot, delivered,
            });
            if (!historyOff) await repo.acknowledgeCompaction(conversationId, toAgent, pendingCompact);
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
        async acknowledge(sessionId: string) {
          if (!sessionId) return;
          await repo.saveAgentContext({
            conversationId, agent: toAgent, sessionId, instructionVersion: APP_INSTRUCTION_VERSION, snapshot, delivered,
          });
        },
      };
    },

    /** Queue memory edits for existing CLI sessions. Each session has its own delivery cursor. */
    async applyNow(conversation: MemoryConversationRef) {
      const parts = services();
      if (!parts) return { applied: false, reason: 'unavailable' };
      const { id, projectId, sessions } = conversation;
      const registered: Array<{ agent: string; sessionId: string }> = await parts.repo.listLatestAgentSessions(id);
      const targets = new Map(registered.map(row => [row.agent, row.sessionId]));
      for (const [agent, sessionId] of Object.entries(sessions ?? {})) {
        if (sessionId && !targets.has(agent)) targets.set(agent, sessionId);
      }
      if (!targets.size) return { applied: false, reason: 'no-session' };
      const stable = (await parts.scopes.stablePrefix(projectId, { includeAppNote: false })).text;
      const rows: SessionMemoryRow[] = await parts.repo.listSessionMemories(id);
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
    async estimate(conversation: MemoryConversationRef | null | undefined) {
      const parts = services();
      if (!parts) return 0;
      const stable = (await parts.scopes.stablePrefix(conversation?.projectId)).text;
      const rows = conversation?.persisted ? await parts.repo.listSessionMemories(conversation.id) : [];
      return estimateTokens(composeContext(stable, rows));
    },

    /** The old on/off switch reads as 'suggest'. */
    async getExtractMode(): Promise<ExtractMode> {
      const repo = services()?.repo;
      if (!repo) return 'off';
      const mode: unknown = await repo.getSetting(EXTRACT_MODE_SETTING, null);
      if (isExtractMode(mode)) return mode;
      return (await repo.getSetting(LEGACY_AUTO_EXTRACT_SETTING, false)) === true ? 'suggest' : 'off';
    },

    async setExtractMode(mode: string): Promise<void> {
      if (!isExtractMode(mode)) throw new Error('Mode memori tidak dikenal.');
      await services()?.repo.setSetting(EXTRACT_MODE_SETTING, mode);
    },

    /** Whether a message continues the CLI session. Off starts a new one each time, without earlier chat or tool output. */
    async getContextEnabled(): Promise<boolean> {
      return (await services()?.repo.getSetting(APP_CONTEXT_SETTING, true)) !== false;
    },

    async setContextEnabled(enabled: boolean): Promise<void> {
      const parts = services();
      if (!parts) throw new Error('Penyimpanan belum siap.');
      await parts.repo.setSetting(APP_CONTEXT_SETTING, enabled);
    },

    /** User-confirmed removal of blocks older versions wrote into agent rules files. */
    async cleanLegacy() {
      const parts = services();
      return parts ? cleanLegacyBlocks(parts.platform) : [];
    },

    /**
     * Undo memories saved by an automatic extraction.
     */
    async undoSaved(saved: SavedMemoryEntry[]) {
      const parts = services();
      if (!parts) return;
      for (const result of [...saved].reverse()) {
        if (result.scope === 'session') {
          await parts.repo.removeSessionFactIfUnchanged(result.conversationId, result.row?.id, result.row?.text);
        }
        // Only session items are saved by extraction; these casts keep the saved-item shape out of the store types.
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        else if (result.scope === 'project' && result.projectId) await parts.scopes.project(result.projectId).undo(result as any);
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        else await parts.scopes.global.undo(result as any);
      }
    },

    /** Wait for an in-flight save before removing a conversation and its metadata. */
    async cancelExtraction(id: string) {
      const pending = extractions.get(id);
      pending?.controller.abort();
      await pending?.work.catch(() => {});
    },

    /**
     * Compact the active agent session: rolling summary + structured state + last 5 messages,
     * then clear the live sessionId so the next turn starts fresh with the compacted packet.
     */
    async compactConversation(
      conversation: Conversation | MemoryConversationRef,
      { tailCount = COMPACT_TAIL_MESSAGES, signal, onProgress }: {
        tailCount?: number;
        signal?: AbortSignal;
        onProgress?: ProgressListener;
      } = {},
    ) {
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
      const sessions = conversation.sessions as Record<string, string | undefined> | undefined;
      const oldSessionId = agent && sessions ? sessions[agent] : undefined;
      if (oldSessionId) closeWarmProcesses(parts.platform, entry => entry.sessionId === oldSessionId);
      if (agent && sessions) delete sessions[agent];
      return result;
    },

    /** Extract memories only while the conversation remains available. */
    async extractFrom(conversation: MemoryConversationRef) {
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
