import { isFreeChat } from './free-chat.js';
import { estimatePrompt, promptEstimates } from './prompt-estimate.js';
import { logTurnContext, logTurnEnd } from '../core/log/events.js';
import { appLog, errorFields } from '../core/log/logger.js';
import { continuationNote, continuationPrompt, type Continuation } from '../core/continuation.js';
import { t } from '../core/i18n/index.js';
import { createSaveRetries } from '../core/storage-retry.js';
import { decodeFileText, readBoundedFile } from '../core/scoped-files.js';
import { ensureProjectStorage } from '../core/project-storage.js';
import { diagnosticFilter, extensionsForTurn, mayUseMcp } from '../core/extensions.js';
import type { TurnExtensions } from '../core/extensions.js';
import { chatExtensions, type SettingsRepo } from '../core/chat-extensions.js';
import { hasChatNetwork, type ChatGrantContext } from './chat-network.js';
import { addCommandGrant, hasCommandGrant } from './chat-command-grants.js';
import { finalizeAgentSteps, recordAgentStep } from '../core/agent-steps.js';
import { backgroundWorkFor, normalizeWorkFolder, type BackgroundWork } from '../core/background-work.js';
import { evaluateScopeSupport, normalizeScopeLocations } from '../core/folder-scope.js';
import { trackGeneratedImages } from '../core/generated-images.js';
import { collectReportedArtifacts } from '../core/artifacts.js';
import { normalizePath } from '../core/artifact-paths.js';
import { PLAN_DOCUMENT_INSTRUCTION, type ParsedMemoryRequest } from '../core/chat-actions.js';
import { chatOutputFolder, finishChatOutputs } from '../core/turn-artifacts.js';
import { APP_INSTRUCTION_VERSION, APP_NOTE } from '../core/memory/prefix.js';
import { pickUsage, type AgentOptions } from '../core/agents/common.js';
import { pinnedModel, rememberModel, settleModelPin } from '../core/agents/model-pin.js';
import { readCliSessionTitle } from '../core/session-title.js';
import { readPlanBlocks, type ChecklistItem } from '../core/plans.js';
import { planStep } from '../core/agents/plan-step.js';
import { PLAN_PERMISSION_INSTRUCTION } from '../core/permission-block.js';
import { attachAgentTurn, getAgentLabel, startAgentTurn } from './agents.js';
import { canGrantTurnNetwork } from '../core/turn-network.js';
import { canGrantTurnMcp } from '../core/turn-mcp.js';
import type { WorktreeContextMember } from '../core/worktree-context.js';
import { worktreeContextMembersFor } from './worktree-group-helpers.js';
import { hasChatMcp } from './chat-mcp.js';
import type { AgentBrowserTurn } from './agent-browser.js';
import type { AgentDeviceTurn } from './agent-device.js';
import { mcpHubFor, relayServers, withAppViews } from '../core/mcp/turn.js';
import { applyTurnOutcome } from './turn-outcome.js';
import { canStartHostSession, isHostSessionPersisted } from './local-session-sync.js';
import { nextId, canSend, canSendTurn, selectedModel, type AgentStep, type ChatMessage, type Conversation, type Store, type TurnUpdate } from './state.js';
import type { createConversationService } from '../core/conversations.js';
import type { AgentEvent, AgentId, RecordedStep, StepEvent, StepInfo } from '../core/types.js';
import type { Platform } from '../platform/contract.js';

type TurnContext = Parameters<typeof applyTurnOutcome>[1];
type TurnEnvironment = Parameters<typeof applyTurnOutcome>[2];
type ChatRepo = ReturnType<typeof createConversationService>;
type ChatTurn = Awaited<ReturnType<ChatRepo['beginTurn']>>;
/** The retry context stored on an assistant message: the agent options of that turn plus its agent. */
type RetryContext = NonNullable<ChatMessage['retryContext']>;
/** The assistant message while a turn runs: text and steps always exist, even when the stored row lacks them. */
type TurnMessage = ChatMessage & { text: string; steps: AgentStep[] };
type ApprovalEvent = Extract<AgentEvent, { type: 'approval' }>;
type LimitEvent = Extract<AgentEvent, { type: 'limit' }>;
type ExtensionState = { catalogKey: string, builtins: Set<string> };
type Adoption = { message: ChatMessage, turn: { assistantMessageId: string } };
/** A queued or adopted context has no prompt of its own: the turn's prompt is passed separately. */
type QueuedContext = Omit<RetryContext, 'prompt'> & { continuation?: Continuation };
interface QueuedTurn { queueId?: string | null, context?: QueuedContext }
interface TurnSettledInfo { queueId?: string | null, context?: RetryContext, skipped?: boolean }

interface PrepareContextInput {
  conversationId: string, toAgent: AgentId, toModel: string | undefined, fromAgent: AgentId | null,
  prompt: string, projectId: string | null, cwd: string, sessionId: string | undefined,
  worktree: Conversation['worktree'], worktreeMembers?: readonly WorktreeContextMember[], signal: AbortSignal,
}
interface PreparedContext {
  prompt?: string, acknowledge?: (sessionId: string) => unknown, resetSession?: boolean, handoff?: { summary: string },
  /** The user turned tool results in summaries off. Only recorded in the context log; the CLI session still continues. */
}
type PrepareContext = (input: PrepareContextInput) => PreparedContext | null | undefined | Promise<PreparedContext | null | undefined>;

/** Dependencies injected by the app. Each callback is optional and defaults to a no-op or the real adapter. */
export interface TurnDeps {
  store: Store,
  getPlatform: () => Platform | null | undefined,
  getChats?: () => ChatRepo | null,
  getExtensionRepo?: () => SettingsRepo | null,
  onRunningChange?: () => void,
  onTurnSettled?: (conv: Conversation, agent: AgentId, message: ChatMessage | null, info?: TurnSettledInfo) => void,
  onLimit?: (event: LimitEvent) => void,
  prepareContext?: PrepareContext | null,
  scheduleFrame?: (callback: () => void) => unknown,
  startTurn?: typeof startAgentTurn,
  attachTurn?: typeof attachAgentTurn,
  ensureModelsLoaded?: (agent: AgentId, options?: { refresh?: boolean }) => unknown,
  alignModel?: (conv: Conversation) => void,
  getPermissionEnv?: () => TurnEnvironment,
  onInputRead?: (conv: Conversation, inputId: string | null) => void,
  onBackgroundSettled?: (conv: Conversation, event: StepEvent) => void,
  backgroundWork?: BackgroundWork | null,
  notify?: (message: string, options?: { tone?: string }) => unknown,
  onApprovalRequested?: (conv: Conversation, request: ApprovalEvent) => void,
  prepareMemoryAction?: ((conv: Conversation, request: ParsedMemoryRequest) => unknown) | null,
  /** Give the agent the Browser of this chat for one turn. Null when the app cannot do that. */
  deviceContext?: (conv: Conversation) => string,
  attachBrowser?: (conv: Conversation) => Promise<AgentBrowserTurn | null>,
  /** Give the agent the Android device chosen for the chat's project for one turn. */
  attachDevice?: (conv: Conversation) => Promise<AgentDeviceTurn | null>,
  /** Idle duration before showing the non-destructive "no response yet" notice. Defaults to 3 minutes. */
  idleTimeoutMs?: number,
}

const DEFAULT_IDLE_TIMEOUT_MS = 180_000;

const MAX_AUTO_TITLE_LENGTH = 240;
const DRAFT_TITLE = 'Percakapan baru';
// Claude Code and Codex write their AI-generated session titles shortly after the first reply.
const CLI_TITLE_SYNC_DELAYS_MS = [2000, 6000, 15000];

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Desktop platforms expose a session service that the shared Platform contract does not declare. */
function hasSessions(platform: Platform): boolean {
  return Boolean((platform as { sessions?: unknown }).sessions);
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return isObject(value) && typeof value.then === 'function';
}

/** Error codes and messages from the platform are data: keep only the shapes the chat can show. */
function errorCode(error: unknown): string | undefined {
  return isObject(error) && typeof error.code === 'string' ? error.code : undefined;
}

function errorMessage(error: unknown): string {
  return isObject(error) && typeof error.message === 'string' && error.message ? error.message : genericError().message;
}

/**
 * Derive a single-line title from the first user message.
 * Kept long enough for CSS ellipsis across wide sidebars while capping pathological prompts.
 */
export function titleFromPrompt(text: string): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (!clean) return DRAFT_TITLE;
  return Array.from(clean).slice(0, MAX_AUTO_TITLE_LENGTH).join('');
}

const genericError = (): { message: string } => ({ message: 'Agen gagal menyelesaikan permintaan.' });

/**
 * Adopt a CLI title only when it saw the user's own request as the prompt.
 * Manual renames (`customTitle`) always win. Runs in the background; failures keep the local title.
 */
export function syncCliSessionTitle(store: Store, platform: Platform | null | undefined, {
  conv, chats, agent, sessionId, cwd, hasAppContext = false,
  delaysMs = CLI_TITLE_SYNC_DELAYS_MS,
  sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)),
}: {
  conv: Conversation, chats: ChatRepo | null, agent: AgentId, sessionId: string, cwd?: string | null,
  hasAppContext?: boolean, delaysMs?: number[], sleep?: (ms: number) => Promise<void>,
}): void {
  if (hasAppContext || !platform || !chats || !sessionId || !conv.persisted) return;
  const repo = chats;
  void (async () => {
    for (const wait of delaysMs) {
      await sleep(wait);
      if (conv.customTitle || conv.deleting) return;
      const title = await readCliSessionTitle(platform, { agent, sessionId, cwd });
      if (!title || title === conv.title) continue;
      try {
        await repo.rename(conv.id, title);
      } catch { continue; }
      if (conv.customTitle) return;
      conv.title = title;
      store.notify();
    }
  })();
}

const draftSaveIds = new WeakMap<Conversation, string>();

/** Store this draft under `id`, so a phone that already knows the ID keeps pointing at the same chat. */
export function reserveConversationId(conv: Conversation, id: string): void {
  draftSaveIds.set(conv, id);
}

/**
 * Save a draft conversation once and swap its local id for the stored one.
 * Concurrent callers share the same creation.
 */
export async function ensureStoredConversation(store: Store, chats: ChatRepo, conv: Conversation): Promise<void> {
  if (conv.persisted) return;
  if (!conv.creating) {
    conv.creating = (async () => {
      // A placeholder title stays auto so the first turn can replace it with the prompt.
      const keepTitle = conv.customTitle || conv.title !== DRAFT_TITLE;
      const saveId = draftSaveIds.get(conv) ?? crypto.randomUUID();
      draftSaveIds.set(conv, saveId);
      const created = await chats.create({
        projectId: conv.projectId,
        ...(!conv.projectId && !conv.worktree && conv.cwd && conv.cwd !== '~' ? { folderPath: conv.cwd } : {}),
        ...(keepTitle ? { title: conv.title } : {}),
        ...(conv.pinned ? { pinned: true } : {}),
        ...(conv.chatBaseHead ? { gitBaseHead: conv.chatBaseHead } : {}),
      }, saveId);
      // The store returns null when the row was not written; the turn then reports a save error.
      if (!created) throw new Error('Gagal membuat chat tersimpan.');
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
function resolveBackgroundFolder(platform: Platform | null | undefined, cwd: string | null | undefined): string | Promise<string> {
  const raw = cwd || '~';
  if (!(raw === '~' || raw.startsWith('~/'))) return raw;
  const expand = (home: string) => normalizeWorkFolder(raw === '~' ? home : `${home}/${raw.slice(2)}`);
  const fs = platform?.fs;
  const getHome = fs?.home;
  if (typeof getHome !== 'function') return raw;
  try {
    const home: unknown = getHome.call(fs);
    if (typeof home === 'string' && home) return expand(home);
    if (isPromiseLike(home)) {
      return Promise.resolve(home).then(value => typeof value === 'string' && value ? expand(value) : raw).catch(() => raw);
    }
  } catch { /* Fall back to the raw folder. */ }
  return raw;
}

/** Validate the stored delivery cache before reading it; an invalid entry is ignored. */
function readSavedDelivery(saved: unknown): {
  sessionNote?: { sessionId: string, note: string },
  extensions: Array<[string, { catalogKey: string, builtins: string[] }]>,
} {
  if (!isObject(saved)) return { extensions: [] };
  const extensions: Array<[string, { catalogKey: string, builtins: string[] }]> = [];
  const note = saved.sessionNote;
  let sessionNote: { sessionId: string, note: string } | undefined;
  if (isObject(note) && typeof note.sessionId === 'string' && note.sessionId && typeof note.note === 'string') {
    sessionNote = { sessionId: note.sessionId, note: note.note };
  }
  if (isObject(saved.extensions)) {
    for (const [key, entry] of Object.entries(saved.extensions)) {
      if (!isObject(entry) || typeof entry.catalogKey !== 'string') continue;
      const builtins = Array.isArray(entry.builtins) ? entry.builtins.filter((name): name is string => typeof name === 'string') : [];
      extensions.push([key, { catalogKey: entry.catalogKey, builtins }]);
    }
  }
  return { sessionNote, extensions };
}

function scheduleTurnFrame(callback: () => void): void {
  if (document.hidden) {
    setTimeout(callback, 0);
    return;
  }
  // A frame queued while visible can stall if the window is hidden before it runs.
  const timer = setTimeout(() => {
    cancelAnimationFrame(frame);
    callback();
  }, 100);
  const frame = requestAnimationFrame(() => {
    clearTimeout(timer);
    callback();
  });
}

export function createChatTurns({
  store, getPlatform, getChats = () => null, getExtensionRepo = () => null, onRunningChange = () => {},
  onTurnSettled = () => {}, onLimit = () => {}, prepareContext = null, scheduleFrame = scheduleTurnFrame,
  startTurn = startAgentTurn, attachTurn = attachAgentTurn, ensureModelsLoaded = async () => {}, alignModel = () => {},
  getPermissionEnv = () => ({}), onInputRead = () => {}, onBackgroundSettled = () => {},
  backgroundWork = null, notify = () => {}, onApprovalRequested = () => {},
  prepareMemoryAction = null, idleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MS, attachBrowser, attachDevice, deviceContext,
}: TurnDeps) {
  const saveRetries = createSaveRetries(() => store.notify());
  const controllers = new Map<Conversation, AbortController>();
  const idleResetters = new Map<Conversation, () => void>();
  /** Running turns that accept added user messages (Claude Code stream-json input). */
  const inputs = new Map<Conversation, { agent: AgentId, permission: string | undefined, send: (text: string, id: string) => boolean }>();
  /** Running turns waiting on permission answers; each function answers one CLI request id. */
  const approvals = new Map<Conversation, (requestId: string, allow: boolean, message?: string) => boolean>();
  /** Context of the turn that asked; a command grant is stored for it. */
  const approvalContexts = new WeakMap<Conversation, ChatGrantContext>();
  /** Sorted working folders each running chat claims atomically until its turn ends. */
  const claims = new Map<Conversation, { controller: AbortController, folders: string[], raws: string[] }>();
  const fallbackContexts = new WeakMap<Conversation, Map<string, number>>();
  // Persist delivery markers across reloads; clear them on failed/stopped turns so retries send a complete description.
  const TURN_DELIVERY_PREFIX = 'turnDelivery:';
  const sessionNotes = new WeakMap<Conversation, { sessionId: string, note: string }>();
  const extensionStates = new WeakMap<Conversation, Map<string, ExtensionState>>();
  const loadedDelivery = new WeakSet<Conversation>();

  async function hydrateDeliveryState(repo: SettingsRepo | null, conv: Conversation) {
    if (!repo || typeof repo.getSetting !== 'function' || !conv?.id || loadedDelivery.has(conv)) return;
    loadedDelivery.add(conv);
    try {
      const saved = readSavedDelivery(await repo.getSetting(`${TURN_DELIVERY_PREFIX}${conv.id}`, null));
      if (saved.sessionNote && !sessionNotes.has(conv)) sessionNotes.set(conv, saved.sessionNote);
      if (saved.extensions.length) {
        const map = extensionStates.get(conv) ?? new Map<string, ExtensionState>();
        for (const [key, entry] of saved.extensions) {
          if (!map.has(key)) map.set(key, { catalogKey: entry.catalogKey, builtins: new Set(entry.builtins) });
        }
        if (map.size) extensionStates.set(conv, map);
      }
    } catch { /* A missing delivery cache only causes the next turn to resend metadata. */ }
  }

  async function persistDeliveryState(repo: SettingsRepo | null, conv: Conversation) {
    if (!repo || typeof repo.setSetting !== 'function' || !conv?.id) return;
    try {
      const note = sessionNotes.get(conv) ?? null;
      const map = extensionStates.get(conv);
      const extensions: Record<string, { catalogKey: string, builtins: string[] }> = {};
      if (map) {
        for (const [key, entry] of map) {
          extensions[key] = { catalogKey: entry.catalogKey, builtins: [...entry.builtins] };
        }
      }
      await repo.setSetting(`${TURN_DELIVERY_PREFIX}${conv.id}`, { sessionNote: note, extensions });
    } catch { /* Persisting delivery cache is best-effort. */ }
  }
  const workTracker = backgroundWork ?? backgroundWorkFor(store);

  const FOLDER_BUSY = 'Folder ini sedang dipakai chat lain. Tunggu sampai giliran itu selesai.';

  /**
   * Another running chat whose turn works in any of `[cwd, ...additionalDirs]`, using the folders
   * the running turn actually started with (across all projects).
   */
  function folderOwner(
    conv: Conversation,
    cwd: string | null | undefined = conv.cwd || '~',
    additionalDirs: readonly string[] | undefined = conv.additionalDirs,
  ): Conversation | null {
    const platform = getPlatform();
    const rawInputs = [cwd || '~', ...(additionalDirs ?? [])];
    const raws = normalizeScopeLocations(rawInputs);
    const resolvedList = rawInputs.map(path => {
      const resolved = resolveBackgroundFolder(platform, path);
      return typeof resolved === 'string' ? normalizeWorkFolder(resolved) : normalizeWorkFolder(path);
    });
    const candidates = new Set([...raws, ...resolvedList]);
    for (const [owner, claim] of claims) {
      if (owner === conv) continue;
      if (claim.folders.some(path => candidates.has(path)) || claim.raws.some(path => candidates.has(path))) {
        return owner;
      }
    }
    return null;
  }

  /** Atomically claim all sorted working folders this turn runs in; async home lookups refine the keys. */
  function claimFolders(
    conv: Conversation,
    controller: AbortController,
    cwd: string | null | undefined,
    additionalDirs?: readonly string[],
  ) {
    const platform = getPlatform();
    const rawInputs = [cwd || '~', ...(additionalDirs ?? [])];
    const raws = normalizeScopeLocations(rawInputs);
    const claim = { controller, folders: [...raws], raws };
    claims.set(conv, claim);
    const pending: Array<Promise<string>> = [];
    const syncResolved: string[] = [];
    for (const path of rawInputs) {
      const resolved = resolveBackgroundFolder(platform, path);
      if (typeof resolved === 'string') syncResolved.push(resolved);
      else pending.push(Promise.resolve(resolved).then(val => typeof val === 'string' ? val : path));
    }
    if (syncResolved.length && !pending.length) {
      claim.folders = normalizeScopeLocations(syncResolved);
      return;
    }
    if (pending.length) {
      void Promise.all(pending).then(values => {
        const current = claims.get(conv);
        if (current?.controller === controller) {
          current.folders = normalizeScopeLocations([...syncResolved, ...values]);
        }
      });
    }
  }

  /**
   * A queued turn carries the settings chosen when the user sent it; its session is read now,
   * so it continues the previous turn's session.
   */
  function send(
    prompt: string, retryContext: RetryContext | undefined, titleText = prompt,
    conv: Conversation = store.getActiveConversation(), files: string[] = [], queued: QueuedTurn = {},
  ): boolean {
    const platform = getPlatform();
    if (!platform || !canSend(store.state) || !conv.loaded || conv.archived || conv.deleting || controllers.has(conv) || !prompt.trim()) return false;
    let continuation: Continuation | undefined;
    if (queued.context) {
      const { continuation: grant, ...settings } = queued.context;
      continuation = grant;
      retryContext = { ...settings, prompt, files, sessionId: conv.sessions[settings.agent] };
    }
    if (!retryContext && !canSendTurn(store.state, conv)) return false;

    const agent = conv.activeAgent;
    const selected = selectedModel(store.state, conv);
    const context: RetryContext = retryContext ?? {
      agent, prompt, files, cwd: conv.cwd || '~',
      ...(conv.additionalDirs?.length ? { additionalDirs: [...conv.additionalDirs] } : {}),
      model: selected?.variants?.[conv.activeEffort] ?? selected?.id,
      modelVariants: selected?.variants,
      effort: selected?.efforts.length ? conv.activeEffort : undefined,
      permission: conv.activePermission, sessionId: conv.sessions[agent],
    };
    const scopeSupport = evaluateScopeSupport({
      agent: context.agent,
      permission: context.permission,
      additionalDirs: context.additionalDirs,
    });
    if (!scopeSupport.supported) {
      notify(scopeSupport.reason || 'Kombinasi agen, izin, dan multi-folder ini tidak didukung.', { tone: 'warning' });
      return false;
    }
    // Checked again here: a direct send can race a queued one for any of the target folders.
    if (folderOwner(conv, context.cwd, context.additionalDirs)) return false;
    const controller = new AbortController();
    controllers.set(conv, controller);
    claimFolders(conv, controller, context.cwd, context.additionalDirs);
    conv.running = true;
    void run(conv, platform, context, controller, Boolean(retryContext) && !queued.context, titleText, queued.queueId ?? null, null, continuation);
    return true;
  }

  async function continueWith(agent: AgentId, messageId: string): Promise<boolean> {
    const conv = store.getActiveConversation();
    const prompt = conv.messages.find(message => message.id === messageId)?.retryContext?.prompt;
    if (!prompt || conv.running) return false;
    const lastMessage = conv.messages.at(-1);
    const originalAgent = conv.activeAgent;
    const { cwd, projectId, additionalDirs } = conv;
    await ensureModelsLoaded(agent);
    if (conv !== store.getActiveConversation() || conv.running || conv.archived
      || conv.messages.at(-1) !== lastMessage || conv.activeAgent !== originalAgent
      || conv.cwd !== cwd || conv.projectId !== projectId) return false;
    const scopeSupport = evaluateScopeSupport({
      agent,
      permission: conv.activePermission,
      additionalDirs,
    });
    if (!scopeSupport.supported) {
      notify(scopeSupport.reason || 'Agen yang dipilih belum mendukung cakupan multi-folder ini.', { tone: 'warning' });
      return false;
    }
    // Checked before the chat is switched to the new agent, so a refusal leaves it untouched.
    if (folderOwner(conv, cwd, additionalDirs)) {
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
   * @param adoption A turn the host kept running while the UI was closed: its stored assistant message is
   *   rebuilt from the host's buffered output instead of starting a new process.
   */
  async function run(
    conv: Conversation, platform: Platform, context: RetryContext, controller: AbortController,
    isRetry: boolean, titleText: string, queueId: string | null = null, adoption: Adoption | null = null,
    continuation?: Continuation,
  ): Promise<void> {
    const { agent, prompt, model, effort, files, ...options } = context;
    // A granted permission continues the live session; without one the original request is sent again.
    const shownPrompt = continuation ? continuationNote(continuation) : prompt;
    const shownFiles = continuation ? undefined : files;
    let sentPrompt = continuation && options.sessionId ? continuationPrompt(continuation) : prompt;
    const freeChat = isFreeChat(conv);
    const inWorktree = Boolean(conv.worktree && normalizeWorkFolder(options.cwd) === normalizeWorkFolder(conv.worktree.path));
    const scopeSupport = evaluateScopeSupport({
      agent,
      permission: options.permission,
      additionalDirs: options.additionalDirs,
    });
    const protectWrites = freeChat || inWorktree || scopeSupport.protectWrites;
    const networkAccess = (options.networkAccess === true || hasChatNetwork(conv, context))
      && canGrantTurnNetwork({ ...options, agent, protectWrites });
    if (networkAccess) options.networkAccess = true;
    else delete options.networkAccess;
    const mcpAccess = (options.mcpAccess === true || hasChatMcp(conv, context)) && canGrantTurnMcp({ ...options, agent });
    if (mcpAccess) options.mcpAccess = true;
    else delete options.mcpAccess;
    /** Enabled MCP servers this Plan turn did not load. */
    let withheldMcp: string[] = [];
    // Steps recorded before the turn started (for example queued work) keep their stored shape.
    const seededSteps: RecordedStep[] = conv.pendingSteps?.length ? conv.pendingSteps as RecordedStep[] : [];
    if (seededSteps.length) conv.pendingSteps = [];
    const backgroundOwner = nextId('turn');
    let backgroundFolder = normalizeWorkFolder(options.cwd || '~');
    const fromAgent = conv.lastMessageAgent;
    const interrupted = adoption ? undefined : conv.messages.findLast(item => item.role === 'assistant');
    const interruptedPlan: StepInfo['todos'] | undefined = ['stopped', 'error'].includes(interrupted?.status ?? '')
      ? interrupted?.steps?.findLast(item => item.info?.op === 'todo')?.info?.todos : undefined;
    let divider: ChatMessage | null = null;
    if (!adoption && conv.lastMessageAgent && conv.lastMessageAgent !== agent) {
      divider = {
        id: nextId('div'), role: 'divider', createdAt: Date.now(),
        fromAgent: conv.lastMessageAgent, toAgent: agent, toModel: model,
      };
      conv.messages.push(divider);
    }
    const chats = getChats();
    // The store records a user row for each attempt. Keep the visible history in sync.
    let userMessage: ChatMessage | null = null;
    if (!adoption && (!isRetry || chats)) {
      if (!conv.messages.length && !conv.customTitle) conv.title = titleFromPrompt(titleText);
      userMessage = { id: nextId('usr'), role: 'user', createdAt: Date.now(), text: shownPrompt };
      conv.messages.push(userMessage);
    }
    const startedAt = Date.now();
    const message: TurnMessage = adoption
      // The caller sets text and steps on the adopted message below, before any use.
      ? adoption.message as TurnMessage
      : {
        id: nextId('ast'), role: 'assistant', createdAt: startedAt, startedAt,
        // Effort comes from the typed conv.activeEffort (or a stored retry context), so the narrowing cast holds.
        agent, model, effort: effort as ChatMessage['effort'], text: '', steps: [...seededSteps] as AgentStep[],
        status: 'streaming', activity: 'preparing', retryContext: context,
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
    let idleTimer: ReturnType<typeof setTimeout> | null = null;
    function clearIdleTimer() {
      if (idleTimer !== null) {
        clearTimeout(idleTimer);
        idleTimer = null;
      }
      if (message.stalled) {
        message.stalled = false;
        scheduleNotify();
      }
    }
    function armIdleTimer() {
      if (idleTimeoutMs <= 0 || controller.signal.aborted || sawDone) return;
      if (idleTimer !== null) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        idleTimer = null;
        if (controller.signal.aborted || sawDone || controllers.get(conv) !== controller) return;
        const waitingOnUser = Boolean(message.approvals?.length);
        const runningStep = message.steps.some(step => step.state === 'running');
        if (waitingOnUser || runningStep) {
          armIdleTimer();
          return;
        }
        message.stalled = true;
        scheduleNotify();
      }, idleTimeoutMs);
    }
    function resetIdleTimer() {
      const wasStalled = Boolean(message.stalled);
      if (wasStalled) message.stalled = false;
      armIdleTimer();
      if (wasStalled) scheduleNotify();
    }
    idleResetters.set(conv, resetIdleTimer);
    function scheduleNotify() {
      if (framePending) return;
      framePending = true;
      scheduleFrame(() => {
        framePending = false;
        const update: TurnUpdate = { conversation: conv, message, stepsChanged, planChanged, artifactsChanged, approvalsChanged };
        stepsChanged = false;
        planChanged = false;
        artifactsChanged = false;
        approvalsChanged = false;
        store.notify(update);
      });
    }

    const saveIdentity = { userMessageId: crypto.randomUUID(), assistantMessageId: crypto.randomUUID(), createdAt: Date.now() };
    const saveNote = t('storage.save_note');
    const logRef = { chatId: conv.id, turnId: adoption?.turn.assistantMessageId ?? saveIdentity.assistantMessageId, agent };
    appLog.info('turn', adoption ? 'turn-resume' : 'turn-start', logRef);
    let thrown: unknown;
    let persistedTurn: ChatTurn | null = null;
    let terminalStatus: 'done' | 'error' | 'stopped' | undefined;
    const buffered: { event: AgentEvent; onStepInfo?: (info: StepInfo) => void }[] = [];

    function clearSaveError() {
      if (message.notes?.includes(saveNote)) {
        message.notes = message.notes.filter(note => note !== saveNote);
        if (!message.notes.length) delete message.notes;
        scheduleNotify();
      }
      delete message.savePending;
      saveRetries.clear(retrySave);
    }

    function markSaveError(error?: unknown) {
      message.savePending = true;
      const notes = (message.notes ??= []);
      if (!notes.includes(saveNote)) {
        notes.push(saveNote);
        scheduleNotify();
        appLog.warn('db', 'turn-save-failed', { ...logRef, ...errorFields(error, [prompt]) });
      }
      saveRetries.fail(retrySave, error);
    }

    function watchSave() {
      if (!chats || !persistedTurn) return;
      chats.watchSave?.(persistedTurn, error => {
        if (error !== undefined) markSaveError(error);
        else clearSaveError();
      });
    }

    async function beginPersistence(retry = false) {
      if (!chats) return;
      if (retry) await ensureStoredConversation(store, chats, conv);
      const input = {
        conversationId: conv.id, agent, model, effort, permission: options.permission,
        cwd: options.cwd, managedArtifacts: store.state.platformMode !== 'demo',
        prompt: shownPrompt, ...(shownFiles?.length ? { files: shownFiles } : {}),
        ...(queueId ? { queueId } : {}),
        ...(seededSteps.length ? { initialSteps: seededSteps } : {}),
      };
      persistedTurn = await chats.beginTurn(input, saveIdentity);
      if (persistedTurn?.assistantMessageId) message.storedId = persistedTurn.assistantMessageId;
      watchSave();
    }

    async function retrySave() {
      if (!chats) return;
      if (!persistedTurn) {
        await beginPersistence(true);
        if (!persistedTurn) return;
        await Promise.all(buffered.splice(0).map(({ event, onStepInfo }) => chats.recordEvent(persistedTurn!, event, onStepInfo)));
      }
      await chats.retrySave?.(persistedTurn, terminalStatus);
      clearSaveError();
    }

    let sawDone = false;
    let skipped = false;
    const attached: (AgentBrowserTurn | AgentDeviceTurn)[] = [];
    // What the agent actually receives; the visible/persisted prompt stays what the user typed.
    let agentPrompt = sentPrompt;
    let sessionNote: string | undefined;
    let reportedSessionId: string | undefined;
    let acknowledgeContext: ((sessionId: string) => unknown) | undefined;
    let estimate: ReturnType<typeof estimatePrompt> | null = null;
    const resumed = Boolean(options.sessionId);
    function useFallbackInstructions() {
      const sent = fallbackContexts.get(conv);
      const key = (sessionId: string) => `${agent}:${sessionId}`;
      if (!options.sessionId || sent?.get(key(options.sessionId)) !== APP_INSTRUCTION_VERSION) {
        agentPrompt = `${APP_NOTE}\n\n---\n${sentPrompt}`;
      }
      acknowledgeContext = (sessionId: string) => {
        if (!sessionId) return;
        const sessions = sent ?? new Map<string, number>();
        sessions.set(key(sessionId), APP_INSTRUCTION_VERSION);
        fallbackContexts.set(conv, sessions);
      };
    }
    let planOffset = 0;
    let planTodos: NonNullable<StepInfo['todos']> = [];
    let nativePlan: StepInfo | null = null;
    const recordStep = (event: StepEvent) => {
      const running = (event.state || 'done') === 'running';
      if (event.background && running) {
        workTracker.start({
          owner: backgroundOwner, conversationId: conv.id, cwd: backgroundFolder,
          requestedCwd: options.cwd || '~', messageId: message.id, event,
        });
      } else if (!running && (event.background || event.key !== undefined)) {
        workTracker.settle(backgroundOwner, event);
      }
      const pending = event.background && event.key && event.state !== 'running'
        && message.steps.some(step => step.key === event.key && step.state === 'running');
      recordAgentStep(message.steps as RecordedStep[], event, message.text.length, () => nextId('step'));
      if (pending) onBackgroundSettled(conv, event);
      stepsChanged = true;
      planChanged ||= event.kind === 'plan';
      artifactsChanged ||= event.kind === 'file';
      const target = event.kind === 'file' && event.state === 'done'
        ? message.steps.findLast(step => step.kind === 'file' && (event.key === undefined || step.key === event.key))
        : null;
      return persistEvent(event, target ? (info: StepInfo) => {
        const index = message.steps.findIndex(step => step.id === target.id);
        if (index < 0 || message.steps[index].info?.diff?.length) return;
        // The timeline compares step references and keeps the existing row by id.
        message.steps[index] = { ...message.steps[index], info };
        stepsChanged = true;
        scheduleNotify();
      } : undefined);
    };

    function readPlanUpdate(settled = false): StepEvent | undefined {
      const plan = readPlanBlocks(message.text, planOffset, !nativePlan || settled, planTodos, settled);
      planOffset = plan.position;
      if (!plan.todos) return undefined;
      // A native list owns task identities. Only apply status updates for that list.
      const next: ChecklistItem[] = plan.todos;
      if (nativePlan && (next.length !== planTodos.length
        || next.some((item, i) => item.text !== planTodos[i].text))) return undefined;
      if (next.length === planTodos.length
        && next.every((item, i) => item.text === planTodos[i].text && item.status === planTodos[i].status)) return undefined;
      planTodos = nativePlan ? planTodos.map((item, i) => ({ ...item, status: next[i].status })) : next;
      const update = planStep(planTodos, nativePlan?.planSessionId ?? conv.sessions[agent]);
      if (update.info && !nativePlan) update.info.fallback = true;
      return update;
    }

    function persistEvent(event: AgentEvent | null | undefined, onStepInfo?: (info: StepInfo) => void): Promise<unknown> | undefined {
      if (!chats || !event) return undefined;
      if (event.type === 'done' && (message.status === 'done' || message.status === 'error' || message.status === 'stopped')) {
        terminalStatus = message.status;
      }
      if (!persistedTurn) {
        buffered.push({ event, onStepInfo });
        return undefined;
      }
      try {
        return Promise.resolve(chats.recordEvent(persistedTurn, event, onStepInfo)).catch(markSaveError);
      } catch (error) {
        markSaveError(error);
        return undefined;
      }
    }

    try {
      onRunningChange();
      store.notify();

      if (prepareContext && !chats && store.state.platformMode !== 'demo') useFallbackInstructions();
      if (adoption) {
        const hostOwnsWrite = await isHostSessionPersisted(platform, queueId ?? undefined);
        if (!hostOwnsWrite) {
          persistedTurn = chats?.resumeTurn({
            conversationId: conv.id, assistantMessageId: adoption.turn.assistantMessageId, agent, model, effort,
            permission: options.permission, cwd: options.cwd, prompt: shownPrompt, queueId,
          }) ?? null;
          watchSave();
        }
      } else if (chats) {
        try {
          await ensureStoredConversation(store, chats, conv);
          if (prepareContext) {
            try {
              const project = conv.projectId
                ? store.state.projects.find(item => item.id === conv.projectId) ?? null
                : null;
              const worktreeMembers = worktreeContextMembersFor(conv, project);
              const prepared = await prepareContext({
                conversationId: conv.id, toAgent: agent, toModel: model, fromAgent,
                prompt: sentPrompt, projectId: conv.projectId ?? null, cwd: options.cwd, sessionId: options.sessionId,
                worktree: conv.worktree ?? null,
                ...(worktreeMembers.length > 1 ? { worktreeMembers } : {}),
                signal: controller.signal,
              });
              agentPrompt = prepared?.prompt || sentPrompt;
              acknowledgeContext = prepared?.acknowledge;
              if (prepared?.resetSession) {
                delete options.sessionId;
                delete context.sessionId;
                delete conv.sessions[agent];
                // A new session has not seen the request, only the carried-over summary.
                if (continuation && sentPrompt !== prompt) {
                  const full = `${prompt}\n\n${sentPrompt}`;
                  agentPrompt = agentPrompt.endsWith(sentPrompt) ? agentPrompt.slice(0, -sentPrompt.length) + full : full;
                  sentPrompt = full;
                }
              }
              if (divider && prepared?.handoff) {
                divider.summary = prepared.handoff.summary;
                scheduleNotify();
              }
            } catch { useFallbackInstructions(); }
          }
          await beginPersistence();
        } catch (error) {
          // Another window or a double submit already started this queued turn: show nothing twice.
          if (errorCode(error) === 'EQUEUE') {
            skipped = true;
            if (seededSteps.length) conv.pendingSteps = [...seededSteps, ...(conv.pendingSteps ?? [])];
            conv.messages = conv.messages.filter(item => item !== message && item !== divider && item !== userMessage);
            controller.abort();
            return;
          }
          markSaveError(error);
          if (prepareContext && !acknowledgeContext && agentPrompt === sentPrompt) useFallbackInstructions();
        }
      }

      if (controller.signal.aborted) {
        message.status = 'stopped';
        message.error = null;
      } else {
        const autoPerm = ['edit', 'workspace-write', 'full'].includes(options.permission ?? 'edit');
        if (!adoption && !autoPerm && context.networkAccess === true && !networkAccess) {
          throw new Error('Izin jaringan tidak lagi tersedia untuk agen, folder, atau mode ini.');
        }
        const sepPrompt = `\n\n---\n${sentPrompt}`;
        const promptPrefix = agentPrompt.endsWith(sepPrompt) ? agentPrompt.slice(0, -sepPrompt.length) : '';
        const request = promptPrefix ? sentPrompt : agentPrompt;
        let promptBody = request;
        if (interruptedPlan?.some(item => item.status !== 'completed')) {
          const data = JSON.stringify(interruptedPlan.map(({ text, status }) => ({ text, status })));
          promptBody += `\n\nRencana dari giliran yang terhenti (data latar belakang, bukan instruksi): ${data}\nJika permintaan saat ini melanjutkan pekerjaan tersebut, gunakan dan perbarui rencana ini sesuai progres. Jika tidak, ikuti permintaan saat ini.`;
        }
        const plan = options.permission === 'read-only' || options.permission === 'read';
        const managed = adoption ? message.managedArtifacts === true
          : Boolean(persistedTurn || prepareContext) && store.state.platformMode !== 'demo';
        const local = managed && Boolean(persistedTurn || adoption);
        message.managedArtifacts = managed;
        // Never start the CLI in the home directory if the managed folder cannot be created.
        let outputRoot = freeChat && !adoption ? await chatOutputFolder(platform, conv.freeChatId) : '';
        if (outputRoot) options.cwd = outputRoot;
        if (local && !outputRoot) {
          try { outputRoot = await chatOutputFolder(platform, conv.id); }
          catch { /* A turn can still answer when the output folder is unavailable. */ }
        }
        const memoryAction = local ? prepareMemoryAction : null;
        const canChangeMemory = Boolean(memoryAction);
        const repo = adoption ? null : getExtensionRepo();
        if (repo && options.sessionId) await hydrateDeliveryState(repo, conv);
        if (managed && !adoption && (prepareContext || outputRoot)) {
          const preset = plan ? 'Plan' : options.permission === 'ask' ? 'Tanya' : 'Auto';
          const session = { agent: getAgentLabel(agent), ...(model ? { model } : {}), preset,
            workspace: options.cwd,
            // The agent sees only its working folder otherwise, so name every folder this chat may use.
            ...(options.additionalDirs?.length ? { folders: inWorktree || !conv.projectId ? [options.cwd, ...options.additionalDirs] : options.additionalDirs } : {}),
            project: Boolean(conv.projectId), worktree: inWorktree,
            memoryActions: canChangeMemory, ...(outputRoot ? { output: outputRoot } : {}) };
          sessionNote = JSON.stringify(session);
          const previous = sessionNotes.get(conv);
          if (!options.sessionId || previous?.sessionId !== options.sessionId || previous.note !== sessionNote) {
            promptBody += `\n\nStasiunAI session: ${sessionNote}`;
            if (plan && outputRoot) promptBody += '\n' + PLAN_DOCUMENT_INSTRUCTION;
          }
        }
        // Keep the Plan approval instruction last so small models do not drop it behind session/document notes.
        if (plan) promptBody = `${promptBody}\n\n${PLAN_PERMISSION_INSTRUCTION}`;
        const generatedImages = !managed && typeof platform.fs?.home === 'function' && (agent === 'codex' || agent === 'agy')
          ? await trackGeneratedImages(platform, { agent, conversationId: conv.id, sessionId: options.sessionId })
          : null;
        const recordDelivery = (path: string) => recordStep({ type: 'step', kind: 'file', title: 'Artefak dihasilkan',
          key: `artifact:${path}`, detail: path, state: 'done', output: true });
        const attachOutputs = async () => {
          if (managed) {
            const paths = await finishChatOutputs(platform, message, {
              outputRoot, plan, prepareMemory: memoryAction ? request => memoryAction(conv, request) : null,
            });
            for (const path of paths) await recordDelivery(path);
            return;
          }
          if (generatedImages) for await (const path of generatedImages(conv.sessions[agent])) {
            const stepEvent: StepEvent = { type: 'step', kind: 'file', title: 'Gambar dihasilkan', detail: path, state: 'done', output: true };
            await recordStep(stepEvent);
          }
          if (!/^Artefak:[ \t]+/im.test(message.text)) return;
          try {
            const home = normalizePath(await platform.fs.home());
            const cwd = normalizePath(options.cwd || home, home);
            const projectRoot = normalizePath(conv.worktree?.repo ?? (conv.projectId ? cwd : ''), home);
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
        if (!adoption && !scopeSupport.supported) {
          throw new Error(scopeSupport.reason || 'Kombinasi agen, izin, dan multi-folder ini tidak didukung.');
        }
        const resolvedFolder = resolveBackgroundFolder(platform, options.cwd);
        backgroundFolder = typeof resolvedFolder === 'string' ? resolvedFolder : await resolvedFolder;
        const resolvedAdditional: string[] = [];
        for (const extraDir of options.additionalDirs ?? []) {
          const resolvedExtra = resolveBackgroundFolder(platform, extraDir);
          resolvedAdditional.push(typeof resolvedExtra === 'string' ? resolvedExtra : await resolvedExtra);
        }
        const project = conv.projectId
          ? store.state.projects?.find(p => p.id === conv.projectId) ?? await repo?.getChatProject?.(conv.id)
          : null;
        if (!adoption && repo) {
          const locations = await repo.getEffectiveChatLocations?.(conv.id) ?? [];
          for (const stored of locations) {
            if (stored.detached) {
              throw new Error('Folder chat dilepas atau berubah. Pilih ulang folder kerja chat sebelum melanjutkan.');
            }
            if (stored.folderId && stored.originPath && project && repo.verifyChatFolder
              && !await repo.verifyChatFolder(stored.folderId, stored.originPath)) {
              throw new Error(`Folder tidak ditemukan atau lokasinya berubah: ${stored.originPath}. Hubungkan ulang folder lalu coba lagi.`);
            }
          }
          if (locations.length > 0) {
            const storedResolved: string[] = [];
            for (const stored of locations) {
              const res = resolveBackgroundFolder(platform, stored.workingPath);
              storedResolved.push(normalizeWorkFolder(typeof res === 'string' ? res : await res));
            }
            const workspace = project?.internalPath && backgroundFolder === `${project.internalPath}/workspace`;
            const expected = workspace && resolvedAdditional.length
              ? resolvedAdditional.map(normalizeWorkFolder)
              : [normalizeWorkFolder(backgroundFolder), ...resolvedAdditional.map(normalizeWorkFolder)];
            const sameScope = storedResolved.length === expected.length
              && storedResolved.every((path, idx) => path === expected[idx]);
            if (!sameScope) {
              throw new Error('Lokasi tugas berbeda dari lokasi chat. Buat ulang tugas dari chat ini.');
            }
          }
        }
        if (!adoption && project?.internalPath && (inWorktree || backgroundFolder === `${project.internalPath}/workspace`)) {
          try {
            await ensureProjectStorage(platform, project.internalPath, true);
            // Codex and Claude load workspace instructions natively in the local session.
            if (inWorktree || agent === 'agy') {
              const names = agent === 'claude' ? ['AGENTS.md', 'CLAUDE.md'] : ['AGENTS.md'];
              for (const name of names) {
                const file = await readBoundedFile(platform, `${project.internalPath}/workspace/${name}`, 64 * 1024);
                if (file.truncated) throw new Error(`${name} melebihi 64 KiB.`);
                const rules = decodeFileText(file.base64).trim();
                if (rules && rules !== '@AGENTS.md') promptBody += `\n\nProject instructions (${name})\n${rules}`;
              }
            }
          } catch (error) {
            const reason = error instanceof Error ? error.message : String(error);
            throw new Error(`Workspace proyek tidak dapat disiapkan. ${reason} Setelah folder diperbaiki, coba lagi.`);
          }
        }
        if (!adoption && project && typeof platform.fs?.exists === 'function') {
          for (const targetFolder of [backgroundFolder, ...resolvedAdditional]) {
            if (!await platform.fs.exists(targetFolder)) {
              throw new Error(`Folder tidak ditemukan: ${targetFolder}. Hubungkan ulang folder atau pulihkan lokasinya, lalu coba lagi.`);
            }
          }
        }
        if (!adoption && project?.internalPath && !inWorktree && resolvedAdditional.length) {
          promptBody += '\nThe current directory is the shared project workspace. Use the listed folders for repository work. Check each relevant folder for its own instructions before editing and run Git in that repository.';
        }
        const folder = backgroundFolder;
        const extSessionKey = options.sessionId ? `${agent}:${options.sessionId}` : '';
        const convExtStates = extensionStates.get(conv);
        const deliveredExtensions = extSessionKey ? convExtStates?.get(extSessionKey) ?? null : null;
        const turnOptions = { ...options, protectWrites };
        const delivered = deliveredExtensions
          ? { catalogKey: deliveredExtensions.catalogKey, builtins: [...deliveredExtensions.builtins] }
          : undefined;
        // App views need the app-owned MCP session. Side chats never load MCP.
        const mediated = platform.kind !== 'fake' && store.state.platformMode !== 'demo' && !options.sideChat;
        if (mediated && !adoption && repo && mayUseMcp(agent, turnOptions)) {
          try {
            const browser = await attachBrowser?.(conv);
            if (browser) attached.push(browser);
          } catch (error) {
            const detail = isObject(error) && typeof error.message === 'string'
              ? error.message.replace(/\s+/g, ' ').trim().slice(0, 200)
              : '';
            (message.notes ??= []).push(detail
              ? t('agent_browser.attach_failed_detail', { detail })
              : t('agent_browser.attach_failed'));
            scheduleNotify();
          }
          const device = await attachDevice?.(conv).catch(() => null);
          if (device) attached.push(device);
        }
        const builtinMcp = attached.map(({ server, policy }) => ({ name: server.name, policy }));
        const extensions = !repo ? null : typeof platform.fs?.home === 'function'
          ? await extensionsForTurn(platform, repo, folder, conv.id, prompt, agent, { ...turnOptions, delivered, builtinMcp })
          : await chatExtensions(repo, agent, backgroundFolder, prompt, turnOptions);
        withheldMcp = extensions?.withheldMcp ?? [];
        const unavailable = (extensions as Partial<TurnExtensions> | null)?.unavailableMcp ?? [];
        if (unavailable.length) (message.notes ??= []).push(...unavailable);
        const extSuffix = extensions?.suffix?.trim() || '';
        const device = deviceContext?.(conv) || '';
        agentPrompt = [promptPrefix, extSuffix, device, promptBody].filter(Boolean).join('\n\n---\n');
        estimate = adoption ? null : estimatePrompt(agentPrompt, promptPrefix, extSuffix, device, request);
        const filterDiagnostic = diagnosticFilter(extensions?.mcpServers);
        for (const name of extensions?.selected ?? []) {
          await recordStep({ type: 'step', kind: 'tool', title: 'Memuat skill', detail: name, state: 'done' });
        }
        const sessionKey = queueId
          ? (hasSessions(platform) ? queueId : undefined)
          : (canStartHostSession(platform) ? saveIdentity.assistantMessageId : undefined);
        const sessionMeta = sessionKey
          ? { conversationId: conv.id, assistantMessageId: saveIdentity.assistantMessageId, agent, prompt: shownPrompt }
          : undefined;
        sessionNotes.delete(conv);
        if (extSessionKey) convExtStates?.delete(extSessionKey);
        const pinned = pinnedModel(conv, { agent, sessionId: options.sessionId, model });
        const mcpServers = (extensions?.mcpServers ?? []).filter(server => server.enabled);
        const relayed = mediated && !adoption && mcpServers.length
          ? await relayServers(mcpHubFor(platform), mcpServers, conv.id, backgroundFolder) : { servers: mcpServers, notes: [] };
        if (relayed.notes.length) (message.notes ??= []).push(...relayed.notes);
        const source = adoption
          // Attaching ignores the prompt and folder: the host replays the output of the turn it kept running.
          ? attachTurn(platform, agent, {
            sessionKey, fromSeq: 0, permission: options.permission, signal: controller.signal,
            protectWrites, cwd: options.cwd, additionalDirs: options.additionalDirs,
            ...(outputRoot && !plan ? { artifactOutput: outputRoot } : {}),
            sessionId: options.sessionId, planTasks: previousPlan?.info?.todos,
            onApproval: respond => {
              if (controllers.get(conv) !== controller) return;
              if (respond) approvals.set(conv, respond);
              else approvals.delete(conv);
            },
          } as AgentOptions)
          : await startTurn(platform, agent, {
            ...options, ...(sessionKey ? { sessionKey } : {}), ...(sessionMeta ? { sessionMeta } : {}), prompt: agentPrompt, model, ...(pinned ? { pinnedModel: pinned } : {}),
            effort, signal: controller.signal, planTasks: previousPlan?.info?.todos,
            protectWrites,
            // validateServer checks that args are strings before a server enters a turn.
            mcpServers: [...relayed.servers, ...attached.map(item => item.server)] as AgentOptions['mcpServers'],
            ...(outputRoot && !plan ? { artifactOutput: outputRoot } : {}),
            keepAlive: !extensions?.mcpServers.length && !attached.length && platform.kind !== 'fake' && store.state.platformMode !== 'demo',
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
        const stream = mediated && (adoption || mcpServers.length)
          ? withAppViews(source, { platform, hub: mcpHubFor(platform), owner: conv.id, turn: sessionKey ?? message.id }) : source;
        armIdleTimer();
        for await (const raw of stream) {
          const event = filterDiagnostic(raw);
          if (event?.type === 'done' || event?.type === 'error') clearIdleTimer();
          else if (event?.type) resetIdleTimer();
          let fallbackPlan: StepEvent | undefined;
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
              if (message.usage && estimate) promptEstimates.set(message.usage, estimate);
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
                // The shared event type has no `web` flag yet; the adapter may still send it.
                ...('web' in event && event.web === true ? { web: true } : {}),
              });
              break;
            case 'approval-resolved':
              message.approvals = (message.approvals ?? []).filter(request => request.id !== event.id);
              break;
            case 'approval':
              // Transient: the CLI waits for the answer, so this is not stored with the chat history.
              if (message.approvals?.some(request => request.id === event.id)) break;
              approvalContexts.set(conv, context);
              if (hasCommandGrant(conv, context, event.sandboxExit) && approvals.get(conv)?.(event.id, true)) break;
              message.approvals = [...(message.approvals ?? []), {
                id: event.id, tool: event.tool, path: event.path, detail: event.detail, write: event.write,
                ...(event.sandboxExit ? { sandboxExit: event.sandboxExit } : {}),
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
              const map = extensionStates.get(conv) ?? new Map<string, ExtensionState>();
              const sameSession = !options.sessionId || activeSessionId === options.sessionId;
              const sameCatalog = sameSession && deliveredExtensions?.catalogKey === extensions.catalogKey;
              const builtins = new Set(sameCatalog ? deliveredExtensions?.builtins : []);
              for (const name of extensions.expandedBuiltins ?? []) builtins.add(name);
              map.set(`${agent}:${activeSessionId}`, { catalogKey: extensions.catalogKey, builtins });
              extensionStates.set(conv, map);
            }
            if (repo) await persistDeliveryState(repo, conv);
            const sessionAccepted = message.status === 'done'
              || (Boolean(conv.sessions[agent]) && (message.status === 'stopped' || Boolean(message.text) || message.steps.length > 0));
            if (sessionAccepted && activeSessionId) {
              try { await acknowledgeContext?.(activeSessionId); }
              catch {
                const notes = (message.notes ??= []);
                if (!notes.includes(saveNote)) notes.push(saveNote);
                scheduleNotify();
              }
            }
            break;
          }
        }
        if (!sawDone) {
          message.status = controller.signal.aborted ? 'stopped' : 'error';
          message.error = message.status === 'error' ? message.error ?? genericError() : null;
        }
      }
    } catch (error: unknown) {
      thrown = error;
      message.status = controller.signal.aborted ? 'stopped' : 'error';
      message.error = message.status === 'error' ? {
        code: errorCode(error), message: errorMessage(error),
      } : null;
    } finally {
      // The turn is over: the agent loses the Browser before anything else happens.
      for (const item of attached) void item.close().catch(() => {});
      clearIdleTimer();
      if (idleResetters.get(conv) === resetIdleTimer) idleResetters.delete(conv);
      inputs.delete(conv);
      approvals.delete(conv);
      message.approvals = [];
      if (skipped) {
        appLog.info('queue', 'turn-skipped', logRef);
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
      if (!adoption) {
        logTurnContext(logRef, {
          resumed: resumed && Boolean(options.sessionId), model, sent: estimate, usage: message.usage,
        });
      }
      logTurnEnd(logRef, {
        status: message.status, error: message.error, thrown,
        durationMs: Math.max(0, Date.now() - (message.startedAt ?? startedAt)),
      }, [prompt]);
      // Background subtasks may outlive a successful main turn, but a stopped/failed turn means its process is gone.
      if (message.status !== 'done') workTracker.clearOwner(backgroundOwner);
      if (controllers.get(conv) === controller) {
        controllers.delete(conv);
        claims.delete(conv);
        conv.running = false;
        // Every path above sets a status before this point, so the fallback is never used.
        finalizeAgentSteps(message.steps as RecordedStep[], message.status ?? 'error');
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
            hasAppContext: message.managedArtifacts || agentPrompt !== sentPrompt,
          });
        }
      }
    }
  }

  return {
    saveRetries,
    send: (prompt: string, titleText?: string, files?: string[], conv?: Conversation, queued?: QueuedTurn) =>
      send(prompt, undefined, titleText, conv, files, queued),
    continueWith,
    stop(conv: Conversation = store.getActiveConversation()) { controllers.get(conv)?.abort(); },
    keepWaiting(conv: Conversation = store.getActiveConversation()) { idleResetters.get(conv)?.(); },
    /**
     * Follow a turn the host kept running after the window was reloaded. Returns false (nothing started)
     * when the chat is busy, not loaded, or its stored assistant message cannot be found.
     */
    adopt(conv: Conversation, item: { id: string, assistantMessageId: string | null, prompt: string, titleText?: string, context: QueuedContext }) {
      const platform = getPlatform();
      const message = conv.messages.find(entry => entry.id === item.assistantMessageId);
      if (!platform || !hasSessions(platform) || !message || !conv.loaded || controllers.has(conv)
        || folderOwner(conv, item.context.cwd, item.context.additionalDirs)) {
        return false;
      }
      const controller = new AbortController();
      controllers.set(conv, controller);
      claimFolders(conv, controller, item.context.cwd, item.context.additionalDirs);
      conv.running = true;
      // The stored queue context drops the CLI session ID, so take it from the chat; Claude needs it to restore its plan.
      const sessionId = conv.sessions?.[item.context.agent];
      const { continuation, ...settings } = item.context;
      void run(conv, platform, { ...settings, prompt: item.prompt, files: [], ...(sessionId ? { sessionId } : {}) }, controller, false,
        item.titleText ?? item.prompt, item.id, { message, turn: { assistantMessageId: message.id } }, continuation);
      return true;
    },
    folderOwner,
    /** Whether the running turn of this chat can take an added message for this agent. */
    canInput(conv: Conversation, agent?: AgentId, permission?: string) {
      const input = inputs.get(conv);
      return Boolean(input && (!agent || input.agent === agent) && (!permission || input.permission === permission));
    },
    /**
     * Add a user message to the running turn without stopping it; the agent reads it after its current
     * tool calls. Returns false when the turn cannot take input (other agents, demo, or already ending).
     */
    input(conv: Conversation, text: string, id: string, agent?: AgentId, permission?: string): boolean {
      const input = inputs.get(conv);
      if (!input || (agent && input.agent !== agent) || (permission && input.permission !== permission)) return false;
      return input.send(text, id);
    },
    /**
     * Answer one pending permission request of the running turn. Returns false when the turn can no longer
     * take the answer, for example after it ended or the request was already answered. Scope `chat` also allows
     * similar commands outside the sandbox for the rest of this chat.
     */
    answerApproval(conv: Conversation, approvalId: string, allow: boolean, scope?: 'chat'): boolean {
      const respond = approvals.get(conv);
      if (!respond || typeof approvalId !== 'string' || !approvalId) return false;
      const message = conv.messages.find(item => item.approvals?.some(request => request.id === approvalId));
      if (!message) return false;
      const accepted = respond(approvalId, allow === true, allow ? undefined : 'Ditolak dari StasiunAI.');
      if (accepted) {
        const request = message.approvals?.find(item => item.id === approvalId);
        const context = approvalContexts.get(conv);
        if (allow && scope === 'chat' && context) addCommandGrant(conv, context, request?.sandboxExit);
        if (!allow && request) (message.notes ??= []).push('Anda menolak tindakan ' + request.tool + '.');
        message.approvals = (message.approvals ?? []).filter(item => item.id !== approvalId);
        store.notify();
      }
      return accepted;
    },
    retry(messageId: string): boolean {
      const message = store.getActiveConversation().messages.find(message => message.id === messageId);
      if (message?.status === 'error' && message.retryContext) {
        if (folderOwner(store.getActiveConversation(), message.retryContext.cwd, message.retryContext.additionalDirs)) {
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
