import type { ChatMoveTarget } from './store/chat-move.js';
import type { openStore } from './store/repo.js';
import { searchTerms, type ConversationFilter } from './store/search.js';
import type { TurnInput } from './store/turns.js';
import type { Platform } from '../platform/contract.js';
import type { AgentEvent, RecordedStep, StepInfo } from './types.js';
import { finalizeAgentSteps, recordAgentStep } from './agent-steps.js';
import { pickUsage } from './agents/common.js';
import { restoreAgyHistoryUsage } from './agents/agy-usage.js';
import { restoreCodexHistoryUsage } from './agents/codex-context.js';
import { fileStepDiff, needsGitDiff } from './step-diff.js';
import { waitForStorageRetry } from './storage-retry.js';

type Store = Awaited<ReturnType<typeof openStore>>;
/** A turn request from the UI: the stored turn input plus the working folder and permission. */
type ChatTurnInput = TurnInput & { permission?: string; cwd: string };
type InsertedTurn = Awaited<ReturnType<Store['insertTurn']>>;
type Turn = ChatTurnInput & InsertedTurn;

interface Output {
  text: string;
  answerOffset?: number;
  steps: RecordedStep[];
  usage: { inputTokens: number; outputTokens: number } | null;
  status: 'streaming' | 'done' | 'error' | 'stopped';
  meta?: Record<string, unknown> | null;
}

interface PendingTurn {
  output: Output;
  savedSteps?: RecordedStep[];
  savedStatus?: Output['status'];
  /** Wait before the next checkpoint, from the size of the last one. */
  nextDelay?: number;
  textQueued?: boolean;
  sessionId: string | null;
  dirty: boolean;
  failed: boolean;
  timer: ReturnType<typeof setTimeout> | null;
  write: Promise<void> | null;
  finalWrite: Promise<void> | null;
  acceptsFollowup?: boolean;
  retryWrite?: Promise<void>;
  checkpointFailed?: boolean;
  onCheckpoint?: (error?: unknown) => void;
}

const batchDelay = 500;
const maxBatchDelay = 5_000;
/** Cap on checkpoint volume: about 64 KB/s, so up to 32 KB keeps the shortest delay. */
const checkpointCharsPerMs = 64;

/** Large checkpoints wait longer, because each one writes the whole text and changed steps to disk again. */
export function checkpointDelay(chars: number): number {
  return Math.min(maxBatchDelay, Math.max(batchDelay, Math.round(chars / checkpointCharsPerMs)));
}

/** Steps whose position differs from the saved list, keyed by position. */
function changedSteps(steps: RecordedStep[], savedSteps: RecordedStep[]): Record<number, RecordedStep> {
  const changes: Record<number, RecordedStep> = {};
  steps.forEach((step, index) => {
    if (step !== savedSteps[index]) changes[index] = step;
  });
  return changes;
}

/** Read the SQLite or storage error code of a caught value, which is `unknown` under strict. */
function errorCode(error: unknown): unknown {
  return (error as { code?: unknown } | null | undefined)?.code;
}

export function createConversationService(platform: Platform, store: Store) {
  const pendingTurns = new WeakMap<Turn, PendingTurn>();

  function persist(turn: Turn, state: PendingTurn): Promise<void> {
    const { output, sessionId } = state;
    state.dirty = false;
    // Snapshot the array because step events can arrive during an asynchronous write.
    const snapshot = {
      ...output, steps: [...output.steps],
      // Late text/diff saves must preserve metadata changes made independently after finalization.
      meta: output.status !== 'streaming' && output.status === state.savedStatus ? undefined : output.meta,
    };
    const stepChanges = state.savedSteps && changedSteps(snapshot.steps, state.savedSteps);
    state.nextDelay = checkpointDelay(snapshot.text.length + JSON.stringify(stepChanges ?? snapshot.steps).length);
    const write = Promise.resolve().then(() => store.saveTurn(turn, snapshot, sessionId, stepChanges));
    state.write = write;
    void write.then(() => {
      state.savedSteps = snapshot.steps;
      state.savedStatus = snapshot.status;
      if (state.checkpointFailed) {
        state.checkpointFailed = false;
        state.onCheckpoint?.();
      }
      if (state.sessionId === sessionId) state.sessionId = null;
      state.write = null;
      if (state.dirty && state.output.status === 'streaming') schedule(turn, state);
    }, error => {
      state.dirty = true;
      state.write = null;
      if (state.output.status === 'streaming') {
        state.checkpointFailed = true;
        state.onCheckpoint?.(error);
        schedule(turn, state, Math.max(batchDelay * 4, state.nextDelay ?? 0));
      }
    });
    return write;
  }

  function schedule(turn: Turn, state: PendingTurn, delay = state.nextDelay ?? batchDelay): void {
    if (state.timer !== null || state.write || state.retryWrite) return;
    state.timer = setTimeout(() => {
      state.timer = null;
      void persist(turn, state);
    }, delay);
  }

  /**
   * Fill in a file step's diff from Git (Codex and agy report only paths). Runs in the background;
   * finalization does not wait for it, and late diffs update steps asynchronously.
   */
  function attachDiff(
    turn: Turn,
    state: PendingTurn,
    stepId: string,
    info: StepInfo,
    onStepInfo?: (info: StepInfo) => void,
  ): void {
    void fileStepDiff(platform, turn.cwd, info).then(next => {
      const step = state.output.steps.find(candidate => candidate.id === stepId);
      if (!next || !step || step.info?.diff?.length) return;
      state.output.steps[state.output.steps.indexOf(step)] = { ...step, info: next };
      state.dirty = true;
      if (state.output.status === 'streaming') {
        schedule(turn, state);
      } else {
        void persistLate(turn, state).catch(error => {
          state.checkpointFailed = true;
          state.onCheckpoint?.(error);
        });
      }
      onStepInfo?.(next);
    }, () => {});
  }

  function persistLate(turn: Turn, state: PendingTurn, beforeWrite?: () => void): Promise<void> {
    const retry = state.retryWrite;
    state.finalWrite = Promise.resolve(state.finalWrite).catch(() => {}).then(async () => {
      await retry?.catch(() => {});
      beforeWrite?.();
      await persist(turn, state);
    });
    return state.finalWrite;
  }

  function recordEvent(
    turn: Turn,
    event: AgentEvent,
    onStepInfo?: (info: StepInfo) => void,
  ): Promise<void> | null | undefined {
    const state = pendingTurns.get(turn);
    if (!state) return undefined;
    const { output } = state;
    function releaseIfFinished(): void {
      if (!state!.acceptsFollowup && !output.steps.some(step => step.background && step.state === 'running')) {
        pendingTurns.delete(turn);
      }
    }
    if (event.type === 'done') {
      if (state.finalWrite) return state.finalWrite;
      output.status = event.status === 'stopped' ? 'stopped'
        : event.status === 'success' && !state.failed ? 'done' : 'error';
      finalizeAgentSteps(output.steps, output.status);
      // Claude can send more text after the last task finishes. Keep the weakly
      // keyed state while the process still holds the original turn.
      state.acceptsFollowup = turn.agent === 'claude' && output.status === 'done'
        && output.steps.some(step => step.background);
      clearTimeout(state.timer ?? undefined);
      state.timer = null;
      const finalWrite = (async () => {
        await state.retryWrite?.catch(() => {});
        await state.write?.catch(() => {});
        for (const delay of [250, 1000, null]) {
          try {
            await persist(turn, state);
            break;
          } catch (error) {
            if (delay === null) throw error;
            await waitForStorageRetry(delay, { waitForVisible: errorCode(error) === 'ENOTSUP' });
          }
        }
        releaseIfFinished();
      })().catch(error => {
        if (state.finalWrite === finalWrite) state.finalWrite = null;
        throw error;
      });
      state.finalWrite = finalWrite;
      return finalWrite;
    }

    if (output.status !== 'streaming') {
      if (event.type === 'text' && event.delta && state.acceptsFollowup) {
        output.text += event.delta;
        // Coalesce chunks that arrive while the previous SQLite write is pending.
        if (!state.textQueued) {
          state.textQueued = true;
          persistLate(turn, state, () => { state.textQueued = false; });
        }
        return state.finalWrite;
      }
      if (event.type !== 'step' || (!event.background && !state.acceptsFollowup)) return undefined;
      recordAgentStep(output.steps, event, output.text.length, () => crypto.randomUUID());
      return persistLate(turn, state).then(releaseIfFinished);
    }
    switch (event.type) {
      case 'meta':
        // Turn outcome (permission block, question) saved with the final write.
        // Adapters send a plain object here, so it is stored as a record.
        output.meta = event.meta && typeof event.meta === 'object' ? event.meta as Record<string, unknown> : null;
        break;
      case 'session':
        if (!event.sessionId) return undefined;
        state.sessionId = event.sessionId;
        break;
      case 'text':
        if (Number.isSafeInteger(event.answerOffset)) output.answerOffset ??= event.answerOffset;
        output.text += event.delta;
        break;
      case 'step': {
        recordAgentStep(output.steps, event, output.text.length, () => crypto.randomUUID());
        const { info } = event;
        if (event.kind === 'file' && event.state === 'done' && info !== undefined && needsGitDiff(info)) {
          const target = output.steps.findLast(step => step.kind === 'file' && (event.key === undefined || step.key === event.key));
          if (target) attachDiff(turn, state, target.id, info, onStepInfo);
        }
        break;
      }
      case 'usage':
        output.usage = pickUsage(event);
        break;
      case 'error':
        state.failed = true;
        return undefined;
      default:
        return undefined;
    }
    state.dirty = true;
    schedule(turn, state);
    return undefined;
  }

  return {
    list(options: ConversationFilter & { query?: string } = {}) {
      const { query = '', ...filter } = options;
      return searchTerms(query).length ? store.searchConversations(query, filter) : store.listConversations(filter);
    },
    create(input: Parameters<Store['createConversation']>[0] = {}, id?: string) {
      return store.createConversation({ ...input, ...(id ? { id } : {}) });
    },
    rename(id: string, title: string) { return store.updateConversation(id, { title }); },
    /** The chat's own permission; null follows the project or global default. */
    setPermission(id: string, permission: string | null) { return store.updateConversation(id, { permission }); },
    /** Move to a project, or to no project with a null `projectId`. Folder scope and sessions change with it. */
    async move(id: string, target: ChatMoveTarget) {
      await store.moveChat(id, target);
      return store.getConversation(id);
    },
    pin(id: string, pinned = true) { return store.updateConversation(id, { pinned }); },
    archive(id: string, archived = true) { return store.updateConversation(id, { archived }); },
    remove(id: string) { return store.updateConversation(id, { archived: true }); },
    /** Permanently deletes the chat with its messages and agent sessions. */
    delete(id: string) { return store.deleteConversation(id); },
    async open(id: string) {
      const conversation = await store.getConversation(id);
      if (!conversation) return null;
      const [messages, latest, handoffs, compactions, workingLocations] = await Promise.all([
        store.listMessages(id, { includeCodexSessionId: true }), store.listLatestAgentSessions(id), store.listHandoffs(id),
        store.listCompactions(id), store.getEffectiveChatLocations(id),
      ]);
      // Stored usage is untrusted JSON, so check its shape before correcting legacy rows.
      const history = messages.map(row => ({ ...row, usage: pickUsage(row.usage) }));
      return {
        conversation, workingLocations, messages: await restoreCodexHistoryUsage(platform, restoreAgyHistoryUsage(history)), handoffs, compactions,
        sessions: Object.fromEntries(latest.map(row => [row.agent, row.sessionId])),
      };
    },
    async beginTurn(input: ChatTurnInput & { initialSteps?: RecordedStep[] }, identity?: Parameters<Store['insertTurn']>[1]): Promise<Turn> {
      const { initialSteps = [], ...turnInput } = input;
      const turn: Turn = { ...turnInput, ...await store.insertTurn(turnInput, identity) };
      pendingTurns.set(turn, {
        output: { text: '', steps: Array.isArray(initialSteps) ? [...initialSteps] : [], usage: null, status: 'streaming' },
        timer: null, write: null, finalWrite: null, dirty: false, failed: false, sessionId: null,
      });
      return turn;
    },
    /**
     * Continue recording an already stored turn whose output is being replayed from the host.
     * The replay starts from the first event, so the final write replaces the partial text and steps.
     */
    resumeTurn(input: ChatTurnInput & { assistantMessageId: string }): Turn {
      const turn = { ...input } as Turn;
      pendingTurns.set(turn, {
        output: { text: '', steps: [], usage: null, status: 'streaming' },
        timer: null, write: null, finalWrite: null, dirty: false, failed: false, sessionId: null,
      });
      return turn;
    },
    watchSave(turn: Turn, onCheckpoint: (error?: unknown) => void) {
      const state = pendingTurns.get(turn);
      if (state) state.onCheckpoint = onCheckpoint;
    },
    async retrySave(turn: Turn, outcome?: Exclude<Output['status'], 'streaming'>): Promise<void> {
      const state = pendingTurns.get(turn);
      if (state) {
        if (!state.retryWrite) {
          const prior = state.finalWrite ?? state.write;
          clearTimeout(state.timer ?? undefined);
          state.timer = null;
          state.retryWrite = Promise.resolve(prior).catch(() => {}).then(() => persist(turn, state)).finally(() => {
            state.retryWrite = undefined;
            if (state.dirty && state.output.status === 'streaming') schedule(turn, state);
          });
        }
        await state.retryWrite;
      }
      if (turn.queueId && outcome) await store.finishQueued(turn.queueId, outcome);
    },
    recordEvent,
  };
}
