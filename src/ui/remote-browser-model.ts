// View model of the phone client: host snapshots mapped onto the same Conversation objects the desktop UI renders.
import type { HostConversationSummary, HostProjectSummary, HostWorkspaceSnapshot } from '../core/remote/host-manager.js';
import type {
  RemoteConversationSnapshot, RemoteMessageSnapshot, RemoteQueueSnapshot, RemoteStepSnapshot, RemoteWorktreeSnapshot,
} from '../core/remote/conversation-snapshot.js';
import { applyDraftDefaults, applyModelCatalogs, toAgent, toEffort, toPermission } from './remote-browser-draft.js';
import { createConversation, createStore } from './state.js';
import type { QuotaSnapshot } from '../core/quota.js';
import type { AgentId, AgentStep, AppState, ChatMessage, Conversation, EffortLevel, PermissionPreset, Project } from './state.js';

function toStep(raw: RemoteStepSnapshot): AgentStep {
  return {
    id: raw.id,
    kind: raw.kind,
    title: raw.title,
    detail: raw.detail,
    state: raw.state,
    ...(raw.key !== undefined ? { key: raw.key } : {}),
    ...(raw.textOffset !== undefined ? { textOffset: raw.textOffset } : {}),
    ...(raw.output ? { output: true } : {}),
    ...(raw.background ? { background: true } : {}),
    ...(raw.info ? { info: raw.info } : {}),
  };
}

function toMessage(raw: RemoteMessageSnapshot): ChatMessage {
  const agent = toAgent(raw.agent);
  const fromAgent = toAgent(raw.fromAgent);
  const nextAgent = toAgent(raw.toAgent);
  return {
    id: raw.id,
    role: raw.role,
    createdAt: raw.createdAt,
    text: raw.text,
    steps: (raw.steps ?? []).map(toStep),
    approvals: raw.approvals ?? [],
    ...(raw.answerOffset !== undefined ? { answerOffset: raw.answerOffset } : {}),
    ...(agent ? { agent } : {}),
    ...(raw.model ? { model: raw.model } : {}),
    ...(raw.effort ? { effort: raw.effort } : {}),
    ...(raw.status ? { status: raw.status } : {}),
    ...(raw.startedAt !== undefined ? { startedAt: raw.startedAt } : {}),
    ...(raw.durationMs !== undefined ? { durationMs: raw.durationMs } : {}),
    ...(raw.activity ? { activity: raw.activity } : {}),
    ...(raw.notes ? { notes: raw.notes } : {}),
    ...(raw.error ? { error: raw.error } : {}),
    ...(raw.managedArtifacts === true ? { managedArtifacts: true } : {}),
    ...(raw.canRetry === true ? { canRetryRemotely: true } : {}),
    ...(raw.usage ? { usage: raw.usage } : {}),
    ...(raw.question ? { question: raw.question } : {}),
    ...(raw.kind ? { kind: raw.kind } : {}),
    ...(fromAgent ? { fromAgent } : {}),
    ...(nextAgent ? { toAgent: nextAgent } : {}),
    ...(raw.toModel ? { toModel: raw.toModel } : {}),
    ...(raw.summary ? { summary: raw.summary } : {}),
  };
}

/** Copy `next` onto `target` and drop fields the host no longer sends, keeping the object identity. */
function replaceFields(target: ChatMessage, next: ChatMessage): void {
  const known = new Map((target.steps ?? []).map(step => [step.id, step]));
  // Unchanged steps keep their object, so open Work Block rows are not redrawn.
  const steps = (next.steps ?? []).map(step => {
    const previous = known.get(step.id);
    return previous && JSON.stringify(previous) === JSON.stringify(step) ? previous : step;
  });
  for (const key of Object.keys(target)) {
    if (!(key in next)) Reflect.deleteProperty(target, key);
  }
  Object.assign(target, next, { steps });
}

function toProject(raw: HostProjectSummary, previous: Project | undefined): Project {
  const now = previous?.createdAt ?? 0;
  const fields = {
    id: raw.id, name: raw.name, path: raw.path, remote: false, archived: false,
    defaultAgent: toAgent(raw.defaultAgent) ?? null, defaultModel: raw.defaultModel ?? null,
    defaultEffort: toEffort(raw.defaultEffort) ?? null, permission: toPermission(raw.permission) ?? null, createdAt: now, updatedAt: now,
  };
  return previous ? Object.assign(previous, fields) : fields;
}

export interface RemoteBrowserModel {
  state: AppState;
  active: () => Conversation | null;
  summary: (id: string) => HostConversationSummary | undefined;
  isTruncated: (id: string) => boolean;
  /** Messages waiting on the Mac; undefined when there are none. */
  queue: (id: string) => RemoteQueueSnapshot | undefined;
  worktree: (id: string) => RemoteWorktreeSnapshot | undefined;
  /** Latest commit of a Git project, or null when the project cannot offer a worktree. */
  projectCommit: (projectId: string | null | undefined) => string | null;
  applyWorkspace: (workspace: HostWorkspaceSnapshot) => void;
  /** Returns false when the chat is no longer listed by the host. */
  applySnapshot: (snapshot: RemoteConversationSnapshot) => boolean;
  select: (id: string) => boolean;
  /** Open the unsent chat of this phone, creating it when there is none. */
  startDraft: () => Conversation;
  /** True until the Mac lists the chat. */
  isDraft: (id: string) => boolean;
  /** The first message is on its way, so the draft can no longer be changed. */
  isDraftSent: () => boolean;
  setDraftSent: (sent: boolean) => void;
  setDraftProject: (projectId: string | null) => void;
  /** Give the unsent chat its own worktree; ignored outside a Git project. */
  setDraftWorktree: (useWorktree: boolean) => void;
  setModel: (id: string, agent: AgentId, model: string, effort: EffortLevel) => void;
  /** `null` follows the project or the Mac settings again. */
  setPermission: (id: string, permission: PermissionPreset | null) => void;
  /** False for a Mac with an older app, which cannot change permissions from here. */
  hasPermissions: () => boolean;
  hasFileTransfers: () => boolean;
  canManageChats: () => boolean;
  /** Null when the Mac does not share its quota. */
  quota: () => QuotaSnapshot | null;
  clear: () => void;
}

export function createRemoteBrowserModel(): RemoteBrowserModel {
  const { state } = createStore();
  const summaries = new Map<string, HostConversationSummary>();
  const truncated = new Set<string>();
  const queues = new Map<string, RemoteQueueSnapshot>();
  const worktrees = new Map<string, RemoteWorktreeSnapshot>();
  const commits = new Map<string, string>();
  let settings: HostWorkspaceSnapshot['settings'] | null = null;
  let quota: QuotaSnapshot | null = null;
  let draft: Conversation | null = null;
  let draftSent = false;
  let draftModelChosen = false;

  function inheritedPermission(conv: Conversation): PermissionPreset {
    const project = state.projects.find(item => item.id === conv.projectId);
    return toPermission(project?.permission) ?? toPermission(settings?.defaultPermission) ?? 'edit';
  }

  function applyDefaults(): void {
    if (!draft) return;
    if (!draft.permissionOverride) draft.activePermission = inheritedPermission(draft);
    const project = state.projects.find(item => item.id === draft?.projectId);
    draft.cwd = project?.path ?? settings?.defaultCwd ?? '~';
    const offered = state.modelsByAgent[draft.activeAgent].some(model => model.id === draft?.activeModel);
    if (!draftModelChosen || !offered) applyDraftDefaults(draft, state, project, settings);
  }

  function clear(): void {
    settings = null;
    quota = null;
    draft = null;
    draftSent = false;
    draftModelChosen = false;
    state.projects = [];
    state.conversations = [];
    state.visibleConversationIds = null;
    state.activeConversationId = '';
    summaries.clear();
    truncated.clear();
    queues.clear();
    worktrees.clear();
    commits.clear();
  }
  clear();

  const projectCommit = (projectId: string | null | undefined) => (projectId ? commits.get(projectId) ?? null : null);
  const find = (id: string) => state.conversations.find(conv => conv.id === id);

  return {
    state,
    clear,
    active: () => find(state.activeConversationId) ?? null,
    summary: id => summaries.get(id),
    isTruncated: id => truncated.has(id),
    queue: id => queues.get(id),
    worktree: id => worktrees.get(id),
    projectCommit,
    hasFileTransfers: () => settings?.fileTransfers === true,
    hasPermissions: () => settings?.defaultPermission !== undefined,
    canManageChats: () => settings?.manageChats === true,
    quota: () => quota,

    applyWorkspace(workspace) {
      const projects = new Map(state.projects.map(project => [project.id, project]));
      state.projects = workspace.projects.map(raw => toProject(raw, projects.get(raw.id)));
      commits.clear();
      for (const raw of workspace.projects) if (raw.git) commits.set(raw.id, raw.git.label);
      const projectIds = new Set(state.projects.map(project => project.id));
      const previous = new Map(state.conversations.map(conv => [conv.id, conv]));
      summaries.clear();
      state.conversations = workspace.conversations.map(raw => {
        summaries.set(raw.id, raw);
        const conv = previous.get(raw.id) ?? createConversation({ id: raw.id, loaded: false, persisted: true });
        conv.title = raw.title;
        conv.projectId = raw.projectId && projectIds.has(raw.projectId) ? raw.projectId : null;
        conv.pinned = raw.pinned ?? false;
        conv.running = raw.running ?? false;
        conv.updatedAt = raw.updatedAt ?? conv.updatedAt;
        const agent = toAgent(raw.agent);
        if (agent && !conv.loaded) conv.activeAgent = agent;
        return conv;
      });
      state.visibleConversationIds = state.conversations.map(conv => conv.id);
      settings = workspace.settings;
      // The Mac's clock reading is old by the time a reset is checked here.
      quota = workspace.quota ? { ...workspace.quota, now: undefined } : null;
      applyModelCatalogs(state, workspace.models);
      if (draft && summaries.has(draft.id)) {
        draft.persisted = true;
        // Its history now comes from the Mac.
        draft.loaded = false;
        draft = null;
        draftSent = false;
      } else if (draft) {
        if (draft.projectId && !projectIds.has(draft.projectId)) draft.projectId = null;
        if (!draftSent) {
          applyDefaults();
          if (projectCommit(draft.projectId) === null) draft.workdirMode = 'project';
        }
        state.conversations.push(draft);
      }
      if (!find(state.activeConversationId)) state.activeConversationId = state.conversations[0]?.id ?? '';
    },

    applySnapshot(snapshot) {
      const conv = find(snapshot.id);
      if (!conv) return false;
      if (!settings?.manageChats) conv.title = snapshot.title;
      conv.cwd = snapshot.cwd;
      conv.activeAgent = toAgent(snapshot.activeAgent) ?? conv.activeAgent;
      conv.activeModel = snapshot.activeModel;
      conv.activeEffort = toEffort(snapshot.activeEffort) ?? conv.activeEffort;
      conv.activePermission = toPermission(snapshot.permission) ?? conv.activePermission;
      conv.permissionOverride = snapshot.permissionOverride ?? conv.permissionOverride;
      conv.remote = snapshot.remote ?? false;
      conv.running = snapshot.running;
      conv.updatedAt = snapshot.updatedAt;
      // From here on the Mac tells which folder the chat uses.
      conv.workdirMode = 'project';
      if (snapshot.queue) queues.set(conv.id, snapshot.queue);
      else queues.delete(conv.id);
      if (snapshot.worktree) worktrees.set(conv.id, snapshot.worktree);
      else worktrees.delete(conv.id);
      if (snapshot.loadError) conv.loadError = snapshot.loadError;
      else delete conv.loadError;
      // A host that is still reading the history must not blank a chat already shown here.
      if (!snapshot.loaded) return true;
      const known = new Map(conv.messages.map(message => [message.id, message]));
      conv.messages = snapshot.messages.map(raw => {
        const next = toMessage(raw);
        const current = known.get(raw.id);
        if (!current) return next;
        replaceFields(current, next);
        return current;
      });
      conv.loaded = true;
      if (snapshot.truncated) truncated.add(conv.id);
      else truncated.delete(conv.id);
      return true;
    },

    select(id) {
      if (!find(id)) return false;
      state.activeConversationId = id;
      return true;
    },

    startDraft() {
      if (!draft) {
        // The Mac stores the chat under this ID, so messages and drafts stay attached to it.
        draft = createConversation({ id: crypto.randomUUID() });
        draftSent = false;
        draftModelChosen = false;
        applyDefaults();
        state.conversations.push(draft);
      }
      state.activeConversationId = draft.id;
      return draft;
    },
    isDraft: id => draft?.id === id,
    isDraftSent: () => draftSent,
    setDraftSent(sent) {
      if (draft) draftSent = sent;
    },
    setDraftProject(projectId) {
      if (!draft || draftSent) return;
      draft.projectId = state.projects.some(project => project.id === projectId) ? projectId : null;
      draftModelChosen = false;
      draft.workdirMode = 'project';
      applyDefaults();
    },
    setDraftWorktree(useWorktree) {
      if (!draft || draftSent) return;
      draft.workdirMode = useWorktree && projectCommit(draft.projectId) !== null ? 'worktree' : 'project';
    },
    setModel(id, agent, modelId, effort) {
      const conv = find(id);
      if (!conv) return;
      if (conv === draft) draftModelChosen = true;
      conv.activeAgent = agent;
      conv.activeModel = modelId;
      conv.activeEffort = effort;
    },
    setPermission(id, permission) {
      const conv = find(id);
      if (!conv) return;
      conv.permissionOverride = permission !== null;
      conv.activePermission = permission ?? inheritedPermission(conv);
    },
  };
}
