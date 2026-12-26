import { searchTerms } from './store/search.js';
import { finalizeAgentSteps, recordAgentStep } from './agent-steps.js';
import { pickUsage } from './agents/common.js';
import { restoreAgyHistoryUsage } from './agents/agy-usage.js';
import { restoreCodexHistoryUsage } from './agents/codex-context.js';
import { fileStepDiff, needsGitDiff } from './step-diff.js';
import { waitForStorageRetry } from './storage-retry.js';

/** @typedef {import('../platform/contract.js').Platform} Platform */
/** @typedef {Awaited<ReturnType<typeof import('./store/repo.js').openStore>>} Store */
/** @typedef {import('./store/turns.js').TurnInput & {permission?: string, cwd: string}} TurnInput */
/** @typedef {import('./agents/common.js').AgentEvent} AgentEvent */
/** @typedef {TurnInput & Awaited<ReturnType<Store['insertTurn']>>} Turn */
/** @typedef {{text: string, answerOffset?: number, steps: import('./agent-steps.js').RecordedStep[],
 *   usage: {inputTokens: number, outputTokens: number} | null,
 *   status: 'streaming' | 'done' | 'error' | 'stopped', meta?: object | null}} Output */
/** @typedef {{output: Output, savedSteps?: Output['steps'], savedStatus?: Output['status'],
 *   sessionId: string | null, dirty: boolean, failed: boolean,
 *   timer: ReturnType<typeof setTimeout> | null, write: Promise<void> | null,
 *   finalWrite: Promise<void> | null, acceptsFollowup?: boolean, textQueued?: boolean}} PendingTurn */

const batchDelay = 500;

function changedSteps(steps, savedSteps) {
  return Object.fromEntries(steps.flatMap((step, index) => step === savedSteps[index] ? [] : [[index, step]]));
}

/** @param {Platform} platform @param {Store} store */
export function createConversationService(platform, store) {
  /** @type {WeakMap<Turn, PendingTurn>} */
  const pendingTurns = new WeakMap();

  /** @param {Turn} turn @param {PendingTurn} state */
  function persist(turn, state) {
    const { output, sessionId } = state;
    state.dirty = false;
    // Snapshot the array because step events can arrive during an asynchronous write.
    const snapshot = { ...output, steps: [...output.steps] };
    const stepChanges = state.savedSteps && changedSteps(snapshot.steps, state.savedSteps);
    const write = Promise.resolve().then(() => store.saveTurn(turn, snapshot, sessionId, stepChanges));
    state.write = write;
    void write.then(() => {
      state.savedSteps = snapshot.steps;
      state.savedStatus = snapshot.status;
      if (state.sessionId === sessionId) state.sessionId = null;
      state.write = null;
      if (state.dirty && state.output.status === 'streaming') schedule(turn, state);
    }, () => {
      state.dirty = true;
      state.write = null;
      if (state.output.status === 'streaming') schedule(turn, state, batchDelay * 4);
    });
    return write;
  }

  /** @param {Turn} turn @param {PendingTurn} state */
  function schedule(turn, state, delay = batchDelay) {
    if (state.timer !== null || state.write) return;
    state.timer = setTimeout(() => {
      state.timer = null;
      persist(turn, state);
    }, delay);
  }

  /**
   * Fill in a file step's diff from Git (Codex and agy report only paths). Runs in the background;
   * finalization does not wait for it, and late diffs update steps asynchronously.
   * @param {Turn} turn @param {PendingTurn} state @param {string} stepId
   * @param {import('./step-info.js').StepInfo} info
   * @param {(info: import('./step-info.js').StepInfo) => void} [onStepInfo]
   */
  function attachDiff(turn, state, stepId, info, onStepInfo) {
    void fileStepDiff(platform, turn.cwd, info).then(next => {
      const step = state.output.steps.find(candidate => candidate.id === stepId);
      if (!next || !step || step.info?.diff?.length) return;
      state.output.steps[state.output.steps.indexOf(step)] = { ...step, info: next };
      state.dirty = true;
      if (state.output.status === 'streaming') {
        schedule(turn, state);
      } else {
        const snapshot = [...state.output.steps];
        state.finalWrite = Promise.resolve(state.finalWrite).catch(() => {}).then(async () => {
          await store.updateMessage(turn.assistantMessageId, { steps: snapshot });
        }).catch(() => {});
      }
      onStepInfo?.(next);
    }, () => {});
  }

  /** @param {Turn} turn @param {AgentEvent} event
   * @param {(info: import('./step-info.js').StepInfo) => void} [onStepInfo] */
  function recordEvent(turn, event, onStepInfo) {
    const state = pendingTurns.get(turn);
    if (!state) return;
    const { output } = state;
    function releaseIfFinished() {
      if (!state.acceptsFollowup && !output.steps.some(step => step.background && step.state === 'running')) {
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
      clearTimeout(state.timer);
      state.timer = null;
      state.finalWrite = (async () => {
        await state.write?.catch(() => {});
        for (const delay of [250, 1000, null]) {
          try {
            await persist(turn, state);
            break;
          } catch (error) {
            if (delay === null) throw error;
            await waitForStorageRetry(delay, { waitForVisible: error?.code === 'ENOTSUP' });
          }
        }
        releaseIfFinished();
      })().catch(error => {
        state.finalWrite = null;
        throw error;
      });
      return state.finalWrite;
    }

    if (output.status !== 'streaming') {
      if (event.type === 'text' && event.delta && state.acceptsFollowup) {
        output.text += event.delta;
        // Coalesce chunks that arrive while the previous SQLite write is pending.
        if (!state.textQueued) {
          state.textQueued = true;
          state.finalWrite = Promise.resolve(state.finalWrite).catch(() => {}).then(async () => {
            state.textQueued = false;
            if (state.savedStatus === output.status) {
              await store.updateMessage(turn.assistantMessageId, { text: output.text });
            } else await persist(turn, state);
          });
        }
        return state.finalWrite;
      }
      if (event.type !== 'step' || (!event.background && !state.acceptsFollowup)) return;
      recordAgentStep(output.steps, event, output.text.length, () => crypto.randomUUID());
      state.finalWrite = Promise.resolve(state.finalWrite).catch(() => {}).then(async () => {
        const steps = [...output.steps];
        if (state.savedSteps && state.savedStatus === output.status) {
          await store.saveTurnStepChanges(turn.assistantMessageId, changedSteps(steps, state.savedSteps));
          state.savedSteps = steps;
        } else await persist(turn, state);
        releaseIfFinished();
      });
      return state.finalWrite;
    }
    switch (event.type) {
      case 'meta':
        // Turn outcome (permission block, question) saved with the final write.
        output.meta = event.meta && typeof event.meta === 'object' ? event.meta : null;
        break;
      case 'session':
        if (!event.sessionId) return;
        state.sessionId = event.sessionId;
        break;
      case 'text':
        if (Number.isSafeInteger(event.answerOffset)) output.answerOffset ??= event.answerOffset;
        output.text += event.delta;
        break;
      case 'step':
        recordAgentStep(output.steps, event, output.text.length, () => crypto.randomUUID());
        if (event.kind === 'file' && event.state === 'done' && needsGitDiff(event.info)) {
          const target = output.steps.findLast(step => step.kind === 'file' && (event.key === undefined || step.key === event.key));
          if (target) attachDiff(turn, state, target.id, event.info, onStepInfo);
        }
        break;
      case 'usage':
        output.usage = pickUsage(event);
        break;
      case 'error':
        state.failed = true;
        return;
      default:
        return;
    }
    state.dirty = true;
    schedule(turn, state);
  }

  return {
    /** @param {import('./store/search.js').ConversationFilter & {query?: string}} [options] */
    list({ query = '', ...filter } = {}) {
      return searchTerms(query).length ? store.searchConversations(query, filter) : store.listConversations(filter);
    },
    /** @param {{projectId?: string | null, title?: string}} [input] */
    create(input = {}) { return store.createConversation(input); },
    /** @param {string} id @param {string} title */
    rename(id, title) { return store.updateConversation(id, { title }); },
    /** The chat's own permission; null follows the project or global default. @param {string} id @param {string | null} permission */
    setPermission(id, permission) { return store.updateConversation(id, { permission }); },
    /** @param {string} id @param {string} projectId */
    move(id, projectId) { return store.updateConversation(id, { projectId }); },
    /** @param {string} id @param {boolean} [pinned] */
    pin(id, pinned = true) { return store.updateConversation(id, { pinned }); },
    /** @param {string} id @param {boolean} [archived] */
    archive(id, archived = true) { return store.updateConversation(id, { archived }); },
    /** @param {string} id */
    remove(id) { return store.updateConversation(id, { archived: true }); },
    /** Permanently deletes the chat with its messages and agent sessions. @param {string} id */
    delete(id) { return store.deleteConversation(id); },
    /** @param {string} id */
    async open(id) {
      const conversation = await store.getConversation(id);
      if (!conversation) return null;
      const [messages, latest, handoffs, compactions] = await Promise.all([
        store.listMessages(id, { includeCodexSessionId: true }), store.listLatestAgentSessions(id), store.listHandoffs(id),
        store.listCompactions(id),
      ]);
      return {
        conversation, messages: await restoreCodexHistoryUsage(platform, restoreAgyHistoryUsage(messages)), handoffs, compactions,
        sessions: Object.fromEntries(latest.map(row => [row.agent, row.sessionId])),
      };
    },
    /** @param {TurnInput & {initialSteps?: import('./agent-steps.js').RecordedStep[]}} input */
    async beginTurn(input) {
      const { initialSteps = [], ...turnInput } = input;
      const turn = { ...turnInput, ...await store.insertTurn(turnInput) };
      pendingTurns.set(turn, {
        output: { text: '', steps: Array.isArray(initialSteps) ? [...initialSteps] : [], usage: null, status: 'streaming' },
        timer: null, write: null, finalWrite: null, dirty: false, failed: false, sessionId: null,
      });
      return turn;
    },
    /**
     * Continue recording an already stored turn whose output is being replayed from the host.
     * The replay starts from the first event, so the final write replaces the partial text and steps.
     * @param {TurnInput & {assistantMessageId: string}} input
     */
    resumeTurn(input) {
      const turn = /** @type {Turn} */ ({ ...input });
      pendingTurns.set(turn, {
        output: { text: '', steps: [], usage: null, status: 'streaming' },
        timer: null, write: null, finalWrite: null, dirty: false, failed: false, sessionId: null,
      });
      return turn;
    },
    recordEvent,
  };
}
