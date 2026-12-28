// View model of the phone client: host snapshots mapped onto the same Conversation objects the desktop UI renders.
import type { HostConversationSummary, HostWorkspaceSnapshot } from '../core/remote/host-manager.js';
import type { RemoteConversationSnapshot, RemoteMessageSnapshot, RemoteStepSnapshot } from '../core/remote/conversation-snapshot.js';
import { createConversation, createStore } from './state.js';
import type { AgentId, AgentStep, AppState, ChatMessage, Conversation, Project } from './state.js';

const AGENTS: readonly AgentId[] = ['claude', 'codex', 'agy'];

function toAgent(value: string | undefined): AgentId | undefined {
  return AGENTS.find(agent => agent === value);
}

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

function toProject(raw: { id: string; name: string; path: string }, previous: Project | undefined): Project {
  const now = previous?.createdAt ?? 0;
  const fields = {
    id: raw.id, name: raw.name, path: raw.path, remote: false, archived: false, defaultAgent: null,
    defaultModel: null, defaultEffort: null, permission: null, createdAt: now, updatedAt: now,
  };
  return previous ? Object.assign(previous, fields) : fields;
}

export interface RemoteBrowserModel {
  state: AppState;
  active: () => Conversation | null;
  summary: (id: string) => HostConversationSummary | undefined;
  isTruncated: (id: string) => boolean;
  applyWorkspace: (workspace: HostWorkspaceSnapshot) => void;
  /** Returns false when the chat is no longer listed by the host. */
  applySnapshot: (snapshot: RemoteConversationSnapshot) => boolean;
  select: (id: string) => boolean;
  clear: () => void;
}

export function createRemoteBrowserModel(): RemoteBrowserModel {
  const { state } = createStore();
  const summaries = new Map<string, HostConversationSummary>();
  const truncated = new Set<string>();

  function clear(): void {
    state.projects = [];
    state.conversations = [];
    state.visibleConversationIds = null;
    state.activeConversationId = '';
    summaries.clear();
    truncated.clear();
  }
  clear();

  const find = (id: string) => state.conversations.find(conv => conv.id === id);

  return {
    state,
    clear,
    active: () => find(state.activeConversationId) ?? null,
    summary: id => summaries.get(id),
    isTruncated: id => truncated.has(id),

    applyWorkspace(workspace) {
      const projects = new Map(state.projects.map(project => [project.id, project]));
      state.projects = workspace.projects.map(raw => toProject(raw, projects.get(raw.id)));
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
      if (!find(state.activeConversationId)) state.activeConversationId = state.conversations[0]?.id ?? '';
    },

    applySnapshot(snapshot) {
      const conv = find(snapshot.id);
      if (!conv) return false;
      conv.title = snapshot.title;
      conv.cwd = snapshot.cwd;
      conv.activeAgent = toAgent(snapshot.activeAgent) ?? conv.activeAgent;
      conv.activeModel = snapshot.activeModel;
      conv.running = snapshot.running;
      conv.updatedAt = snapshot.updatedAt;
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
  };
}
