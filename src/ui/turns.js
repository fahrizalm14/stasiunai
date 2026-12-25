import { diagnosticFilter, extensionsForTurn } from '../core/extensions.js';
import { chatExtensions } from '../core/chat-extensions.js';
import { hasChatNetwork } from './chat-network.js';
import { finalizeAgentSteps, recordAgentStep } from '../core/agent-steps.js';
import { backgroundWorkFor, normalizeWorkFolder } from '../core/background-work.js';
import { trackGeneratedImages } from '../core/generated-images.js';
import { collectReportedArtifacts } from '../core/artifacts.js';
import { normalizePath } from '../core/artifact-paths.js';
import { PLAN_DOCUMENT_INSTRUCTION } from '../core/chat-actions.js';
import { chatOutputFolder, finishChatOutputs } from '../core/turn-artifacts.js';
import { APP_INSTRUCTION_VERSION, APP_NOTE } from '../core/memory/prefix.js';
import { pickUsage } from '../core/agents/common.js';
import { pinnedModel, rememberModel, settleModelPin } from '../core/agents/model-pin.js';
import { readCliSessionTitle } from '../core/session-title.js';
import { planStep, readPlanBlocks } from '../core/plans.js';
import { PLAN_PERMISSION_INSTRUCTION } from '../core/permission-block.js';
import { attachAgentTurn, getAgentLabel, startAgentTurn } from './agents.js';
import { canGrantTurnNetwork } from '../core/turn-network.js';
import { canGrantTurnMcp } from '../core/turn-mcp.js';
import { hasChatMcp } from './chat-mcp.js';
import { applyTurnOutcome } from './turn-outcome.js';
import { nextId, canSend, canSendTurn, selectedModel } from './state.js';

const MAX_AUTO_TITLE_LENGTH = 240;
const DRAFT_TITLE = 'Percakapan baru';
// Claude Code and Codex write their AI-generated session titles shortly after the first reply.
const CLI_TITLE_SYNC_DELAYS_MS = [2000, 6000, 15000];

/**
 * Derive a single-line title from the first user message.
 * Kept long enough for CSS ellipsis across wide sidebars while capping pathological prompts.
 * @param {string} text
 * @returns {string}
 */
export function titleFromPrompt(text) {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (!clean) return DRAFT_TITLE;
  return Array.from(clean).slice(0, MAX_AUTO_TITLE_LENGTH).join('');
}

const genericError = () => ({ message: 'Agen gagal menyelesaikan permintaan.' });

/**
 * Adopt a CLI title only when it saw the user's own request as the prompt.
 * Manual renames (`customTitle`) always win. Runs in the background; failures keep the local title.
 * @param {any} store
 * @param {any} platform
 * @param {{ conv: import('./state.js').Conversation, chats: any, agent: string, sessionId: string, cwd?: string | null,
 *   hasAppContext?: boolean, delaysMs?: number[], sleep?: (ms: number) => Promise<void> }} input
 */
export function syncCliSessionTitle(store, platform, {
  conv, chats, agent, sessionId, cwd, hasAppContext = false,
  delaysMs = CLI_TITLE_SYNC_DELAYS_MS,
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
}) {
  if (hasAppContext || !platform || !chats || !sessionId || !conv.persisted) return;
  void (async () => {
    for (const wait of delaysMs) {
      await sleep(wait);
      if (conv.customTitle || conv.deleting) return;
      const title = await readCliSessionTitle(platform, { agent, sessionId, cwd });
      if (!title || title === conv.title) continue;
      try {
        await chats.rename(conv.id, title);
      } catch { continue; }
      if (conv.customTitle) return;
      conv.title = title;
      store.notify();
    }
  })();
}

/**
 * Save a draft conversation once and swap its local id for the stored one.
 * Concurrent callers share the same creation.
 * @param {ReturnType<typeof import('./state.js').createStore>} store @param {any} chats
 * @param {import('./state.js').Conversation} conv
 */
export async function ensureStoredConversation(store, chats, conv) {
  if (conv.persisted) return;
  if (!conv.creating) {
    conv.creating = (async () => {
      // A placeholder title stays auto so the first turn can replace it with the prompt.
      const keepTitle = conv.customTitle || conv.title !== DRAFT_TITLE;
      const created = await chats.create({
        projectId: conv.projectId, ...(keepTitle ? { title: conv.title } : {}),
        ...(conv.pinned ? { pinned: true } : {}),
        ...(conv.chatBaseHead ? { gitBaseHead: conv.chatBaseHead } : {}),
      });
      const oldId = conv.id;
      conv.id = created.id;
      conv.persisted = true;
      store.state.conversations = store.state.conversations.filter(item => item === conv || item.id !== created.id);
      if (store.state.activeConversationId === oldId) store.state.activeConversationId = conv.id;
      if (conv.permissionOverride) {
        try { await chats.setPermission?.(created.id, conv.activePermission); }
        catch { store.state.historyError = 'Gagal menyimpan izin chat. Periksa izin saat membuka ulang chat.'; }
      }
      store.notify();
    })().finally(() => { conv.creating = undefined; });
  }
  await conv.creating;
}

/** Resolve the folder used when a turn's process starts, matching the adapter's cwd. */
function resolveBackgroundFolder(platform, cwd) {
  const raw = cwd || '~';
  if (!(raw === '~' || raw.startsWith('~/'))) return raw;
  const expand = home => normalizeWorkFolder(raw === '~' ? home : `${home}/${raw.slice(2)}`);
  const getHome = platform?.fs?.home;
  if (typeof getHome !== 'function') return raw;
  try {
    const home = getHome.call(platform.fs);
    if (typeof home === 'string' && home) return expand(home);
    if (home && typeof home.then === 'function') {
      return Promise.resolve(home).then(value => typeof value === 'string' && value ? expand(value) : raw).catch(() => raw);
    }
  } catch { /* Fall back to the raw folder. */ }
  return raw;
}

/**
 * @param {{
 *   store: any, getPlatform: () => any, getChats: () => any, getExtensionRepo?: () => any,
 *   ensureModelsLoaded?: (agent: any, options?: {refresh?: boolean}) => any,
 *   alignModel?: (conv: any) => void,
 *   onRunningChange?: () => void,
 *   onLimit?: (event: any) => void,
 *   getPermissionEnv?: () => {platformKind?: string, accessState?: any},
 *   prepareContext?: (input: any) => any,
 *   prepareMemoryAction?: (conv: any, request: any) => any,
 *   onTurnSettled?: (conv: any, agent: any, message: any, info?: any) => void,
 *   onInputRead?: (conv: any, id: string) => void,
 *   onBackgroundSettled?: (conv: any, step: any) => void,
 *   notify?: (message: string, options?: any) => unknown,
 *   onApprovalRequested?: (conv: any, request: any) => void,
 *   [extra: string]: any,
 * }} deps
 */
export function createChatTurns({
  store, getPlatform, getChats = () => null, getExtensionRepo = () => null, onRunningChange = () => {},
  onTurnSettled = () => {}, onLimit = () => {}, prepareContext = null, scheduleFrame = requestAnimationFrame,
  startTurn = startAgentTurn, attachTurn = attachAgentTurn, ensureModelsLoaded = async () => {}, alignModel = () => {},
  getPermissionEnv = () => ({}), onInputRead = () => {}, onBackgroundSettled = () => {},
  backgroundWork = null, notify = () => {}, onApprovalRequested = () => {},
  prepareMemoryAction = null,
}) {
  /** @type {Map<import('./state.js').Conversation, AbortController>} */
  const controllers = new Map();
  /** Running turns that accept added user messages (Claude Code stream-json input). */
  const inputs = new Map();
  /** Running turns waiting on permission answers; each function answers one CLI request id. */
  const approvals = new Map();
  /** Folder each running chat really works in, held until its own turn ends. @type {Map<any, {controller: AbortController, folder: string, raw: string}>} */
  const claims = new Map();
  const fallbackContexts = new WeakMap();
  // Persist delivery markers across reloads; clear them on failed/stopped turns so retries send a complete description.
  const TURN_DELIVERY_PREFIX = 'turnDelivery:';
  const sessionNotes = new WeakMap();
  /** @type {WeakMap<any, Map<string, { catalogKey: string, builtins: Set<string> }>>} */
  const extensionStates = new WeakMap();
  const loadedDelivery = new WeakSet();

  async function hydrateDeliveryState(repo, conv) {
    if (!repo || typeof repo.getSetting !== 'function' || !conv?.id || loadedDelivery.has(conv)) return;
    loadedDelivery.add(conv);
    try {
      const saved = await repo.getSetting(`${TURN_DELIVERY_PREFIX}${conv.id}`, null);
      if (!saved || typeof saved !== 'object') return;
      if (saved.sessionNote?.sessionId && typeof saved.sessionNote.note === 'string' && !sessionNotes.has(conv)) {
        sessionNotes.set(conv, { sessionId: saved.sessionNote.sessionId, note: saved.sessionNote.note });
      }
      if (saved.extensions && typeof saved.extensions === 'object') {
        const map = extensionStates.get(conv) ?? new Map();
        for (const [key, entry] of Object.entries(saved.extensions)) {
          if (entry && typeof entry.catalogKey === 'string' && !map.has(key)) {
            map.set(key, { catalogKey: entry.catalogKey, builtins: new Set(Array.isArray(entry.builtins) ? entry.builtins : []) });
          }
        }
        if (map.size) extensionStates.set(conv, map);
      }
    } catch { /* A missing delivery cache only causes the next turn to resend metadata. */ }
  }

  async function persistDeliveryState(repo, conv) {
    if (!repo || typeof repo.setSetting !== 'function' || !conv?.id) return;
    try {
      const note = sessionNotes.get(conv) ?? null;
      const map = extensionStates.get(conv);
      /** @type {Record<string, { catalogKey: string, builtins: string[] }>} */
      const extensions = {};
      if (map) {
        for (const [key, entry] of map) {
          extensions[key] = { catalogKey: entry.catalogKey, builtins: [...entry.builtins] };
        }
      }
      await repo.setSetting(`${TURN_DELIVERY_PREFIX}${conv.id}`, { sessionNote: note, extensions });
    } catch { /* Persisting delivery cache is best-effort. */ }
  }
  const workTracker = backgroundWork ?? backgroundWorkFor(store);

  /**
   * Another running chat whose turn works in the same folder as `cwd`, using the folder the turn
   * actually started with (not the chat's current folder).
   * @param {any} conv @param {string} [cwd]
   */
  const FOLDER_BUSY = 'Folder ini sedang dipakai chat lain. Tunggu sampai giliran itu selesai.';

  function folderOwner(conv, cwd = conv.cwd || '~') {
    const resolved = resolveBackgroundFolder(getPlatform(), cwd || '~');
    const raw = normalizeWorkFolder(cwd || '~');
    const folder = typeof resolved === 'string' ? normalizeWorkFolder(resolved) : raw;
    for (const [owner, claim] of claims) {
      // The raw key also matches while an async home lookup has not resolved yet on either side.
      if (owner !== conv && (claim.folder === folder || claim.raw === raw)) return owner;
    }
    return null;
  }

  /** Record the folder this turn runs in; an async home lookup refines the key once it resolves. */
  function claimFolder(conv, controller, cwd) {
    const platform = getPlatform();
    const raw = normalizeWorkFolder(cwd || '~');
    claims.set(conv, { controller, folder: raw, raw });
    const resolved = resolveBackgroundFolder(platform, cwd);
    if (typeof resolved === 'string') {
      claims.get(conv).folder = normalizeWorkFolder(resolved);
      return;
    }
    void Promise.resolve(resolved).then(value => {
      const claim = claims.get(conv);
      if (claim?.controller === controller && typeof value === 'string') claim.folder = normalizeWorkFolder(value);
    });
  }

  /**
   * @param {{queueId?: string | null, context?: any}} [queued] A queued turn carries the settings chosen
   *   when the user sent it; its session is read now, so it continues the previous turn's session.
   */
  function send(prompt, retryContext, titleText = prompt, conv = store.getActiveConversation(), files = [], queued = {}) {
    const platform = getPlatform();
    if (!platform || !canSend(store.state) || !conv.loaded || conv.archived || conv.deleting || controllers.has(conv) || !prompt.trim()) return false;
    if (queued.context) retryContext = { ...queued.context, prompt, files, sessionId: conv.sessions[queued.context.agent] };
    if (!retryContext && !canSendTurn(store.state, conv)) return false;

    const agent = conv.activeAgent;
    const selected = selectedModel(store.state, conv);
    const context = retryContext ?? {
      agent, prompt, files, cwd: conv.cwd || '~', model: selected?.variants?.[conv.activeEffort] ?? selected?.id,
      modelVariants: selected?.variants,
      effort: selected?.efforts.length ? conv.activeEffort : undefined,
      permission: conv.activePermission, sessionId: conv.sessions[agent],
      ...(agent === 'agy' && conv.remote ? { remote: true } : {}),
    };
    // Checked again here: a direct send can race a queued one for the same folder.
    if (folderOwner(conv, context.cwd)) return false;
    const controller = new AbortController();
    controllers.set(conv, controller);
    claimFolder(conv, controller, context.cwd);
    conv.running = true;
    void run(conv, platform, context, controller, Boolean(retryContext) && !queued.context, titleText, queued.queueId ?? null);
    return true;
  }

  async function continueWith(agent, messageId) {
    const conv = store.getActiveConversation();
    const prompt = conv.messages.find(message => message.id === messageId)?.retryContext?.prompt;
    if (!prompt || conv.running) return false;
    const lastMessage = conv.messages.at(-1);
    const originalAgent = conv.activeAgent;
    const { cwd, projectId } = conv;
    await ensureModelsLoaded(agent);
    if (conv !== store.getActiveConversation() || conv.running || conv.archived
      || conv.messages.at(-1) !== lastMessage || conv.activeAgent !== originalAgent
      || conv.cwd !== cwd || conv.projectId !== projectId) return false;
    // Checked before the chat is switched to the new agent, so a refusal leaves it untouched.
    if (folderOwner(conv, cwd)) {
      notify(FOLDER_BUSY, { tone: 'warning' });
      return false;
    }
    conv.activeAgent = agent;
    conv.activeModel = '';
    conv.configuredModel = false;
    alignModel(conv);
    if (send(prompt, undefined, prompt, conv)) return true;
    store.notify();
    return false;
  }

  /**
   * @param {{message: import('./state.js').ChatMessage, turn: {assistantMessageId: string}} | null} [adoption]
   *   A turn the host kept running while the UI was closed: its stored assistant message is rebuilt from the
   *   host's buffered output instead of starting a new process.
   */
  async function run(conv, platform, context, controller, isRetry, titleText, queueId = null, adoption = null) {
    const { agent, prompt, model, effort, files, ...options } = context;
    const protectWrites = Boolean(conv.worktree && normalizeWorkFolder(options.cwd) === normalizeWorkFolder(conv.worktree.path));
    const networkAccess = (options.networkAccess === true || hasChatNetwork(conv, context))
      && canGrantTurnNetwork({ ...options, agent, protectWrites });
    if (networkAccess) options.networkAccess = true;
    else delete options.networkAccess;
    const mcpAccess = (options.mcpAccess === true || hasChatMcp(conv, context)) && canGrantTurnMcp({ ...options, agent });
    if (mcpAccess) options.mcpAccess = true;
    else delete options.mcpAccess;
    /** @type {string[]} Enabled MCP servers this Plan turn did not load. */
    let withheldMcp = [];
    const seededSteps = conv.pendingSteps?.length ? conv.pendingSteps : [];
    if (seededSteps.length) conv.pendingSteps = [];
    const backgroundOwner = nextId('turn');
    let backgroundFolder = normalizeWorkFolder(options.cwd || '~');
    const fromAgent = conv.lastMessageAgent;
    const interrupted = !adoption && conv.messages.findLast(item => item.role === 'assistant');
    const interruptedPlan = ['stopped', 'error'].includes(interrupted?.status)
      ? interrupted.steps?.findLast(item => item.info?.op === 'todo')?.info?.todos : null;
    /** @type {import('./state.js').ChatMessage | null} */
    let divider = null;
    if (!adoption && conv.lastMessageAgent && conv.lastMessageAgent !== agent) {
      divider = {
        id: nextId('div'), role: 'divider', createdAt: Date.now(),
        fromAgent: conv.lastMessageAgent, toAgent: agent, toModel: model,
      };
      conv.messages.push(divider);
    }
    const chats = getChats();
    // The store records a user row for each attempt. Keep the visible history in sync.
    /** @type {import('./state.js').ChatMessage | null} */
    let userMessage = null;
    if (!adoption && (!isRetry || chats)) {
      if (!conv.messages.length && !conv.customTitle) conv.title = titleFromPrompt(titleText);
      userMessage = { id: nextId('usr'), role: 'user', createdAt: Date.now(), text: prompt };
      conv.messages.push(userMessage);
    }
    const startedAt = Date.now();
    /** @type {import('./state.js').ChatMessage} */
    const message = adoption ? adoption.message : {
      id: nextId('ast'), role: 'assistant', createdAt: startedAt, startedAt,
      agent, model, effort, text: '', steps: [...seededSteps], status: 'streaming', activity: 'preparing', retryContext: context,
    };
    if (adoption) {
      // The replay delivers the whole turn again, so start from an empty message that keeps its identity.
      Object.assign(message, {
        text: '', steps: [], status: 'streaming', activity: 'waiting', error: null, usage: undefined,
        answerOffset: undefined, notes: undefined, denials: undefined, networkIssue: undefined, mcpIssue: undefined, approvals: [], retryContext: context,
      });
    } else conv.messages.push(message);
    conv.lastMessageAgent = agent;
    conv.updatedAt = Date.now();

    let framePending = false;
    let stepsChanged = false;
    let planChanged = false;
    let artifactsChanged = false;
    // Permission cards sit above the composer, so the chat must re-render them even mid-stream.
    let approvalsChanged = false;
    function scheduleNotify() {
      if (framePending) return;
      framePending = true;
      scheduleFrame(() => {
        framePending = false;
        const update = { conversation: conv, message, stepsChanged, planChanged, artifactsChanged, approvalsChanged };
        stepsChanged = false;
        planChanged = false;
        artifactsChanged = false;
        approvalsChanged = false;
        store.notify(update);
      });
    }

    function markSaveError() {
      conv.localHistory = true;
      const notes = (message.notes ??= []);
      if (!notes.includes('Gagal menyimpan')) {
        notes.push('Gagal menyimpan');
        scheduleNotify();
      }
    }

    /** @type {any} */
    let persistedTurn = null;
    let sawDone = false;
    let skipped = false;
    // What the agent actually receives; the visible/persisted prompt stays what the user typed.
    let agentPrompt = prompt;
    let sessionNote;
    let reportedSessionId;
    let acknowledgeContext;
    function useFallbackInstructions() {
      const sent = fallbackContexts.get(conv);
      const key = sessionId => `${agent}:${sessionId}`;
      if (!options.sessionId || sent?.get(key(options.sessionId)) !== APP_INSTRUCTION_VERSION) {
        agentPrompt = `${APP_NOTE}\n\n---\n${prompt}`;
      }
      acknowledgeContext = (sessionId) => {
        if (!sessionId) return;
        const sessions = sent ?? new Map();
        sessions.set(key(sessionId), APP_INSTRUCTION_VERSION);
        fallbackContexts.set(conv, sessions);
      };
    }
    let planOffset = 0;
    let planTodos = [];
    let nativePlan = null;
    const recordStep = event => {
      const running = (event?.state || 'done') === 'running';
      if (event?.background && running) {
        workTracker.start({
          owner: backgroundOwner, conversationId: conv.id, cwd: backgroundFolder,
          requestedCwd: options.cwd || '~', messageId: message.id, event,
        });
      } else if (!running && (event?.background || event?.key !== undefined)) {
        workTracker.settle(backgroundOwner, event);
      }
      const pending = event.background && event.key && event.state !== 'running'
        && message.steps.some(step => step.key === event.key && step.state === 'running');
      recordAgentStep(/** @type {any} */ (message.steps), event, message.text.length, () => nextId('step'));
      if (pending) onBackgroundSettled(conv, event);
      stepsChanged = true;
      planChanged ||= event.kind === 'plan';
      artifactsChanged ||= event.kind === 'file';
      const target = event.kind === 'file' && event.state === 'done'
        ? message.steps.findLast(step => step.kind === 'file' && (event.key === undefined || step.key === event.key))
        : null;
      return persistEvent(event, target ? info => {
        const index = message.steps.findIndex(step => step.id === target.id);
        if (index < 0 || message.steps[index].info?.diff?.length) return;
        // The timeline compares step references and keeps the existing row by id.
        message.steps[index] = { ...message.steps[index], info };
        stepsChanged = true;
        scheduleNotify();
      } : undefined);
    };

    function readPlanUpdate(settled = false) {
      const plan = readPlanBlocks(message.text, planOffset, !nativePlan || settled, planTodos, settled);
      planOffset = plan.position;
      if (!plan.todos) return;
      // A native list owns task identities. Only apply status updates for that list.
      const next = plan.todos;
      if (nativePlan && (next.length !== planTodos.length
        || next.some((item, i) => item.text !== planTodos[i].text))) return;
      if (next.length === planTodos.length
        && next.every((item, i) => item.text === planTodos[i].text && item.status === planTodos[i].status)) return;
      planTodos = nativePlan ? planTodos.map((item, i) => ({ ...item, status: next[i].status })) : next;
      const update = planStep(planTodos, nativePlan?.planSessionId ?? conv.sessions[agent]);
      if (!nativePlan) update.info.fallback = true;
      return update;
    }

    /** @param {any} event @param {(info: import('../core/step-info.js').StepInfo) => void} [onStepInfo] */
    function persistEvent(event, onStepInfo) {
      if (!persistedTurn || !event) return;
      try {
        return Promise.resolve(chats.recordEvent(persistedTurn, event, onStepInfo)).catch(markSaveError);
      } catch {
        markSaveError();
      }
    }

    try {
      onRunningChange();
      store.notify();

      if (prepareContext && !chats && store.state.platformMode !== 'demo') useFallbackInstructions();
      if (adoption) persistedTurn = chats?.resumeTurn?.({
        conversationId: conv.id, assistantMessageId: adoption.turn.assistantMessageId, agent, model, effort,
        permission: options.permission, cwd: options.cwd, remote: Boolean(options.remote), prompt, queueId,
      }) ?? null;
      else if (chats) {
        try {
          await ensureStoredConversation(store, chats, conv);
          if (prepareContext) {
            try {
              const prepared = await prepareContext({
                conversationId: conv.id, toAgent: agent, toModel: model, fromAgent,
                prompt, projectId: conv.projectId ?? null, cwd: options.cwd, sessionId: options.sessionId,
                worktree: conv.worktree ?? null, signal: controller.signal,
              });
              agentPrompt = prepared?.prompt || prompt;
              acknowledgeContext = prepared?.acknowledge;
              if (prepared?.resetSession) {
                delete options.sessionId;
                delete context.sessionId;
                delete conv.sessions[agent];
              }
              if (divider && prepared?.handoff) {
                divider.summary = prepared.handoff.summary;
                scheduleNotify();
              }
            } catch { useFallbackInstructions(); }
          }
          persistedTurn = await chats.beginTurn({
            conversationId: conv.id,
            agent,
            model,
            effort,
            permission: options.permission,
            cwd: options.cwd,
            remote: Boolean(options.remote),
            managedArtifacts: store.state.platformMode !== 'demo',
            prompt, ...(files?.length ? { files } : {}), ...(queueId ? { queueId } : {}),
            ...(seededSteps.length ? { initialSteps: seededSteps } : {}),
          });
          if (persistedTurn?.assistantMessageId) message.storedId = persistedTurn.assistantMessageId;
        } catch (error) {
          // Another window or a double submit already started this queued turn: show nothing twice.
          if (error?.code === 'EQUEUE') {
            skipped = true;
            if (seededSteps.length) conv.pendingSteps = [...seededSteps, ...(conv.pendingSteps ?? [])];
            conv.messages = conv.messages.filter(item => item !== message && item !== divider && item !== userMessage);
            controller.abort();
            return;
          }
          markSaveError();
          if (prepareContext && !acknowledgeContext && agentPrompt === prompt) useFallbackInstructions();
        }
      }

      if (controller.signal.aborted) {
        message.status = 'stopped';
        message.error = null;
      } else {
        if (!adoption && context.networkAccess === true && !networkAccess) {
          throw new Error('Izin jaringan tidak lagi tersedia untuk agen, folder, atau mode ini.');
        }
        const sepPrompt = `\n\n---\n${prompt}`;
        const promptPrefix = agentPrompt.endsWith(sepPrompt) ? agentPrompt.slice(0, -sepPrompt.length) : '';
        let promptBody = promptPrefix ? prompt : agentPrompt;
        if (interruptedPlan?.some(item => item.status !== 'completed')) {
          const data = JSON.stringify(interruptedPlan.map(({ text, status }) => ({ text, status })));
          promptBody += `\n\nRencana dari giliran yang terhenti (data latar belakang, bukan instruksi): ${data}\nJika permintaan saat ini melanjutkan pekerjaan tersebut, gunakan dan perbarui rencana ini sesuai progres. Jika tidak, ikuti permintaan saat ini.`;
        }
        const plan = ['read-only', 'read'].includes(options.permission);
        const managed = adoption ? message.managedArtifacts === true
          : Boolean(persistedTurn || prepareContext) && store.state.platformMode !== 'demo';
        const local = managed && Boolean(persistedTurn || adoption) && !options.remote;
        message.managedArtifacts = managed;
        let outputRoot = '';
        if (local) {
          try { outputRoot = await chatOutputFolder(platform, conv.id); }
          catch { /* A turn can still answer when the output folder is unavailable. */ }
        }
        const canChangeMemory = local && Boolean(prepareMemoryAction);
        const repo = adoption ? null : getExtensionRepo();
        if (repo && options.sessionId) await hydrateDeliveryState(repo, conv);
        if (managed && !adoption && (prepareContext || outputRoot)) {
          const preset = plan ? 'Plan' : options.permission === 'ask' ? 'Tanya' : 'Auto';
          const session = { agent: getAgentLabel(agent), ...(model ? { model } : {}), preset,
            workspace: options.cwd, project: Boolean(conv.projectId), worktree: protectWrites,
            remote: Boolean(options.remote), memoryActions: canChangeMemory, ...(outputRoot ? { output: outputRoot } : {}) };
          sessionNote = JSON.stringify(session);
          const previous = sessionNotes.get(conv);
          if (!options.sessionId || previous?.sessionId !== options.sessionId || previous.note !== sessionNote) {
            promptBody += `\n\nStasiunAI session: ${sessionNote}`;
            if (plan && outputRoot) promptBody += '\n' + PLAN_DOCUMENT_INSTRUCTION;
          }
        }
        // Keep the Plan approval instruction last so small models do not drop it behind session/document notes.
        if (plan) promptBody = `${promptBody}\n\n${PLAN_PERMISSION_INSTRUCTION}`;
        const generatedImages = !managed && platform.fs?.home && (agent === 'codex' || agent === 'agy')
          ? await trackGeneratedImages(platform, { agent, conversationId: conv.id, sessionId: options.sessionId })
          : null;
        const recordDelivery = path => recordStep({ type: 'step', kind: 'file', title: 'Artefak dihasilkan',
          key: `artifact:${path}`, detail: path, state: 'done', output: true });
        const attachOutputs = async () => {
          if (managed) {
            const paths = await finishChatOutputs(platform, message, {
              outputRoot, plan, prepareMemory: canChangeMemory ? request => prepareMemoryAction(conv, request) : null,
            });
            for (const path of paths) await recordDelivery(path);
            return;
          }
          if (generatedImages) for await (const path of generatedImages(conv.sessions[agent])) {
            const stepEvent = { type: 'step', kind: 'file', title: 'Gambar dihasilkan', detail: path, state: 'done', output: true };
            await recordStep(stepEvent);
          }
          if (!/^Artefak:[ \t]+/im.test(message.text)) return;
          try {
            const home = normalizePath(await platform.fs.home());
            const cwd = normalizePath(options.cwd || home, home);
            const projectRoot = normalizePath(store.state.projects?.find(project => project.id === conv.projectId)?.path, home);
            for (const item of await collectReportedArtifacts(platform, message.text, { home, cwd, projectRoot })) {
              if (message.steps.some(step => step.kind === 'file'
                && [step.detail, step.info?.path, ...(step.info?.files ?? []).map(file => file.path)].includes(item.path))) continue;
              await recordStep({ type: 'step', kind: 'file', title: 'Artefak dihasilkan',
                detail: item.path, state: 'done', output: true, info: { op: 'create', path: item.path } });
            }
          } catch { /* A missing output cannot change the conversation result. */ }
        };
        const previousPlan = agent === 'claude' && options.sessionId
          ? conv.messages.flatMap(item => item.steps || []).findLast(item =>
            item.info?.op === 'todo' && item.info.planSessionId === options.sessionId && !item.info.fallback) : null;
        message.activity = 'waiting';
        scheduleNotify();
        const resolvedFolder = resolveBackgroundFolder(platform, options.cwd);
        backgroundFolder = typeof resolvedFolder === 'string' ? resolvedFolder : await resolvedFolder;
        const project = store.state.projects?.find(p => p.id === conv.projectId);
        const folder = project?.path ? await resolveBackgroundFolder(platform, project.path) : backgroundFolder;
        const extSessionKey = options.sessionId ? `${agent}:${options.sessionId}` : '';
        const convExtStates = extensionStates.get(conv);
        const deliveredExtensions = extSessionKey ? convExtStates?.get(extSessionKey) ?? null : null;
        const extensions = !repo ? null : platform.fs?.home
          ? await extensionsForTurn(platform, repo, folder, conv.id, prompt, agent, {
            ...options, protectWrites, delivered: deliveredExtensions,
          })
          : await chatExtensions(repo, agent, backgroundFolder, prompt, { ...options, protectWrites });
        withheldMcp = extensions?.withheldMcp ?? [];
        const extSuffix = extensions?.suffix?.trim() || '';
        agentPrompt = [promptPrefix, extSuffix, promptBody].filter(Boolean).join('\n\n---\n');
        const filterDiagnostic = diagnosticFilter(extensions?.mcpServers);
        for (const name of extensions?.selected ?? []) {
          await recordStep({ type: 'step', kind: 'tool', title: 'Memuat skill', detail: name, state: 'done' });
        }
        const sessionKey = platform.sessions && queueId ? queueId : undefined;
        sessionNotes.delete(conv);
        if (extSessionKey) convExtStates?.delete(extSessionKey);
        const pinned = pinnedModel(conv, { agent, sessionId: options.sessionId, model });
        const stream = adoption ? attachTurn(platform, agent, {
          sessionKey, fromSeq: 0, permission: options.permission, signal: controller.signal,
          sessionId: options.sessionId, planTasks: previousPlan?.info.todos,
          onApproval: respond => {
            if (controllers.get(conv) !== controller) return;
            if (respond) approvals.set(conv, respond);
            else approvals.delete(conv);
          },
        }) : await startTurn(platform, agent, {
          ...options, ...(sessionKey ? { sessionKey } : {}), prompt: agentPrompt, model, ...(pinned ? { pinnedModel: pinned } : {}),
          effort, signal: controller.signal, planTasks: previousPlan?.info.todos,
          protectWrites, mcpServers: extensions?.mcpServers ?? [], ...(outputRoot && !plan ? { artifactOutput: outputRoot } : {}),
          keepAlive: !extensions?.mcpServers.length && platform.kind !== 'fake' && store.state.platformMode !== 'demo',
          onBackgroundStep: raw => {
            const event = filterDiagnostic(raw);
            // Claude's answer to a finished background task continues this reply in the chat.
            if (event.type === 'text') {
              if (event.delta) {
                message.text += event.delta;
                void persistEvent(event);
              }
            } else if (event.type === 'step') {
              void recordStep(event);
            }
            scheduleNotify();
          },
          onInput: sendInput => {
            if (controllers.get(conv) !== controller) return;
            if (sendInput && !networkAccess) inputs.set(conv, { agent, permission: options.permission, send: sendInput });
            else inputs.delete(conv);
          },
          onApproval: respond => {
            if (controllers.get(conv) !== controller) return;
            if (respond) approvals.set(conv, respond);
            else approvals.delete(conv);
          },
        }, store.state.platformMode === 'demo');
        for await (const raw of stream) {
          const event = filterDiagnostic(raw);
          let fallbackPlan;
          switch (event?.type) {
            case 'session':
              if (event.sessionId) {
                const sid = String(event.sessionId);
                reportedSessionId = sid;
                conv.sessions[agent] = sid;
                if (agent === 'claude') rememberModel(conv, { sessionId: sid, model, resolved: event.model });
                if (!context.sessionId) context.sessionId = sid;
              }
              break;
            case 'text':
              if (typeof event.delta === 'string') {
                if (event.delta) message.activity = 'working';
                if (Number.isSafeInteger(event.answerOffset)) message.answerOffset ??= event.answerOffset;
                message.text += event.delta;
                if (/[\r\n`~]/.test(event.delta)) fallbackPlan = readPlanUpdate();
              }
              break;
            case 'step':
              message.activity = 'working';
              if (event.kind === 'plan' && event.info?.op === 'todo') {
                nativePlan = event.info;
                planTodos = event.info.todos ?? [];
                planOffset = message.text.length;
              }
              void recordStep(event);
              if (event.kind === 'input') onInputRead(conv, event.info?.inputId ?? null);
              break;
            case 'usage':
              message.usage = pickUsage(event);
              break;
            case 'limit':
              message.limit = event;
              onLimit(event);
              break;
            case 'info':
              (message.notes ??= []).push(event.message);
              break;
            case 'denied':
              (message.notes ??= []).push('Izin ditolak untuk ' + event.tool + (event.path ? ' · ' + event.path : ''));
              (message.denials ??= []).push({
                tool: event.tool, path: event.path, write: event.write, key: event.key,
                ...(event.web ? { web: true } : {}),
              });
              break;
            case 'approval-resolved':
              message.approvals = (message.approvals ?? []).filter(request => request.id !== event.id);
              break;
            case 'approval':
              // Transient: the CLI waits for the answer, so this is not stored with the chat history.
              if (message.approvals?.some(request => request.id === event.id)) break;
              message.approvals = [...(message.approvals ?? []), {
                id: event.id, tool: event.tool, path: event.path, detail: event.detail, write: event.write,
              }];
              onApprovalRequested(conv, event);
              break;
            case 'error':
              message.error = { code: event.code, message: event.message || genericError().message };
              message.status = 'error';
              break;
            case 'done':
              sawDone = true;
              if (event.status === 'stopped') {
                message.status = 'stopped';
                message.error = null;
              } else if (event.status === 'success' && !message.error) {
                message.status = 'done';
                fallbackPlan = readPlanUpdate(true);
              } else {
                message.status = 'error';
                message.error ??= genericError();
              }
              break;
          }
          if (event?.type === 'done') {
            if (fallbackPlan) await recordStep(fallbackPlan);
            fallbackPlan = undefined;
            await attachOutputs();
            const meta = applyTurnOutcome(message, context, { ...getPermissionEnv(), protectWrites, networkAccess, mcpAccess, withheldMcp });
            if (meta) await persistEvent({ type: 'meta', meta });
          }
          if (event?.type === 'approval' || event?.type === 'approval-resolved') approvalsChanged = true;
          const write = event?.type === 'step' || event?.type === 'approval' ? undefined : persistEvent(event);
          if (fallbackPlan) void recordStep(fallbackPlan);
          scheduleNotify();
          if (event?.type === 'done') {
            await write;
            // A retry may target an older session than the one selected in the UI.
            const activeSessionId = reportedSessionId ?? options.sessionId;
            if (sessionNote && activeSessionId && message.status === 'done') {
              sessionNotes.set(conv, { sessionId: activeSessionId, note: sessionNote });
            }
            if (extensions?.catalogKey && activeSessionId && message.status === 'done') {
              const map = extensionStates.get(conv) ?? new Map();
              const sameSession = !options.sessionId || activeSessionId === options.sessionId;
              const sameCatalog = sameSession && deliveredExtensions?.catalogKey === extensions.catalogKey;
              const builtins = new Set(sameCatalog ? deliveredExtensions.builtins : []);
              for (const name of extensions.expandedBuiltins ?? []) builtins.add(name);
              map.set(`${agent}:${activeSessionId}`, { catalogKey: extensions.catalogKey, builtins });
              extensionStates.set(conv, map);
            }
            if (repo) await persistDeliveryState(repo, conv);
            const sessionAccepted = message.status === 'done'
              || (Boolean(conv.sessions[agent]) && (message.status === 'stopped' || Boolean(message.text) || message.steps.length > 0));
            if (sessionAccepted && activeSessionId) {
              try { await acknowledgeContext?.(activeSessionId); } catch { markSaveError(); }
            }
            break;
          }
        }
        if (!sawDone) {
          message.status = controller.signal.aborted ? 'stopped' : 'error';
          message.error = message.status === 'error' ? message.error ?? genericError() : null;
        }
      }
    } catch (error) {
      message.status = controller.signal.aborted ? 'stopped' : 'error';
      message.error = message.status === 'error' ? {
        code: error?.code, message: error?.message || genericError().message,
      } : null;
    } finally {
      inputs.delete(conv);
      approvals.delete(conv);
      message.approvals = [];
      if (skipped) {
        workTracker.clearOwner(backgroundOwner);
        if (controllers.get(conv) === controller) {
          controllers.delete(conv);
          claims.delete(conv);
          conv.running = false;
        }
        onRunningChange();
        onTurnSettled(conv, agent, null, { queueId, skipped: true });
        store.notify();
        return;
      }
      if (!sawDone) {
        // Streams that throw or end without a terminal event still record retry context.
        const meta = applyTurnOutcome(message, context, { ...getPermissionEnv(), protectWrites, networkAccess, mcpAccess, withheldMcp });
        if (meta) await persistEvent({ type: 'meta', meta });
        await persistEvent({ type: 'done', status: message.status === 'stopped' ? 'stopped' : 'error' });
      }
      // Background subtasks may outlive a successful main turn, but a stopped/failed turn means its process is gone.
      if (message.status !== 'done') workTracker.clearOwner(backgroundOwner);
      if (controllers.get(conv) === controller) {
        controllers.delete(conv);
        claims.delete(conv);
        conv.running = false;
        finalizeAgentSteps(/** @type {any} */ (message.steps), message.status);
        if (agent === 'claude') settleModelPin(conv, message.status);
        message.durationMs = Math.max(0, Date.now() - (message.startedAt ?? startedAt));
        conv.updatedAt = Date.now();
        if (conv.archived && conv !== store.getActiveConversation()) {
          store.state.conversations = store.state.conversations.filter(item => item !== conv);
        }
        onRunningChange();
        onTurnSettled(conv, agent, message, { queueId, context });
        store.notify();
        if (message.status === 'done' && conv.sessions[agent]) {
          syncCliSessionTitle(store, platform, {
            conv, chats: getChats(), agent, sessionId: conv.sessions[agent], cwd: options.cwd,
            // A resumed or replayed session can still have app context in its opening prompt.
            hasAppContext: message.managedArtifacts || agentPrompt !== prompt,
          });
        }
      }
    }
  }

  return {
    send: (prompt, titleText, files, conv, queued) => send(prompt, undefined, titleText, conv, files, queued),
    continueWith,
    stop(conv = store.getActiveConversation()) { controllers.get(conv)?.abort(); },
    /**
     * Follow a turn the host kept running after the window was reloaded. Returns false (nothing started)
     * when the chat is busy, not loaded, or its stored assistant message cannot be found.
     * @param {import('./state.js').Conversation} conv
     * @param {{id: string, assistantMessageId: string | null, prompt: string, titleText?: string, context: any}} item
     */
    adopt(conv, item) {
      const platform = getPlatform();
      const message = conv.messages.find(entry => entry.id === item.assistantMessageId);
      if (!platform?.sessions || !message || !conv.loaded || controllers.has(conv) || folderOwner(conv, item.context.cwd)) {
        return false;
      }
      const controller = new AbortController();
      controllers.set(conv, controller);
      claimFolder(conv, controller, item.context.cwd);
      conv.running = true;
      // The stored queue context drops the CLI session ID, so take it from the chat; Claude needs it to restore its plan.
      const sessionId = conv.sessions?.[item.context.agent];
      void run(conv, platform, { ...item.context, prompt: item.prompt, files: [], ...(sessionId ? { sessionId } : {}) }, controller, false,
        item.titleText ?? item.prompt, item.id, { message, turn: { assistantMessageId: message.id } });
      return true;
    },
    folderOwner,
    /** Whether the running turn of this chat can take an added message for this agent. */
    canInput(conv, agent, permission) {
      const input = inputs.get(conv);
      return Boolean(input && (!agent || input.agent === agent) && (!permission || input.permission === permission));
    },
    /**
     * Add a user message to the running turn without stopping it; the agent reads it after its current
     * tool calls. Returns false when the turn cannot take input (other agents, demo, or already ending).
     */
    input(conv, text, id, agent, permission) {
      const input = inputs.get(conv);
      if (!input || (agent && input.agent !== agent) || (permission && input.permission !== permission)) return false;
      return input.send(text, id);
    },
    /**
     * Answer one pending permission request of the running turn. Returns false when the turn can no longer
     * take the answer, for example after it ended or the request was already answered.
     * @param {import('./state.js').Conversation} conv @param {string} approvalId @param {boolean} allow
     */
    answerApproval(conv, approvalId, allow) {
      const respond = approvals.get(conv);
      if (!respond || typeof approvalId !== 'string' || !approvalId) return false;
      const message = conv.messages.find(item => item.approvals?.some(request => request.id === approvalId));
      if (!message) return false;
      const accepted = respond(approvalId, allow === true, allow ? undefined : 'Ditolak dari StasiunAI.');
      if (accepted) {
        const request = message.approvals.find(item => item.id === approvalId);
        if (!allow && request) (message.notes ??= []).push('Anda menolak tindakan ' + request.tool + '.');
        message.approvals = message.approvals.filter(item => item.id !== approvalId);
        store.notify();
      }
      return accepted;
    },
    retry(messageId) {
      const message = store.getActiveConversation().messages.find(message => message.id === messageId);
      if (message?.status === 'error' && message.retryContext) {
        if (folderOwner(store.getActiveConversation(), message.retryContext.cwd)) {
          notify(FOLDER_BUSY, { tone: 'warning' });
          return false;
        }
        const { networkAccess: _networkAccess, mcpAccess: _mcpAccess, ...context } = message.retryContext;
        return send(context.prompt, context);
      }
      return false;
    },
  };
}
