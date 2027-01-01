// Shared serializable snapshot of a StasiunAI conversation for the unified Remote host
// and mobile browser client. Preserves step identity, order, checklist items, and approvals.
import type { SandboxExit, StepInfo } from '../types.js';
import { MISSING_SESSION_CODE } from '../agents/missing-session.js';
import type { AgentStep, ChatMessage, Conversation } from '../../ui/state.js';

export interface RemoteStepSnapshot {
  id: string;
  key?: string;
  kind: AgentStep['kind'];
  title: string;
  detail: string;
  state: string;
  textOffset?: number;
  background?: boolean;
  output?: boolean;
  added?: number;
  removed?: number;
  file?: string;
  todos?: RemoteChecklistItem[];
  /** Bounded copy of the step metadata, so the phone draws the same Work Block as the desktop. */
  info?: StepInfo;
}

export interface RemoteChecklistItem {
  id: string;
  text: string;
  status: 'pending' | 'in_progress' | 'done';
}

export interface RemoteApprovalSnapshot {
  id: string;
  tool: string;
  path?: string;
  detail?: string;
  write: boolean;
  sandboxExit?: SandboxExit;
}

export interface RemoteMessageSnapshot {
  id: string;
  role: 'user' | 'assistant' | 'divider';
  createdAt: number;
  text: string;
  answerOffset?: number;
  agent?: string;
  model?: string;
  status?: ChatMessage['status'];
  startedAt?: number;
  durationMs?: number;
  activity?: ChatMessage['activity'];
  notes?: string[];
  error?: { code?: string; message: string } | null;
  /** Absent on older hosts. The retry context stays on the Mac. */
  canRetry?: true;
  managedArtifacts?: true;
  steps?: RemoteStepSnapshot[];
  checklist?: RemoteChecklistItem[];
  approvals?: RemoteApprovalSnapshot[];
  effort?: ChatMessage['effort'];
  usage?: ChatMessage['usage'];
  question?: ChatMessage['question'];
  kind?: ChatMessage['kind'];
  fromAgent?: string;
  toAgent?: string;
  toModel?: string;
  summary?: string;
}

export interface RemoteQueueItem {
  id: string;
  text: string;
  kind: string;
  agent: string;
  /** Already handed to the running turn; it can no longer be changed. */
  added?: boolean;
  /** Can join the running turn without stopping it. */
  joinable?: boolean;
}

export interface RemoteQueueSnapshot {
  items: RemoteQueueItem[];
  paused: boolean;
  /** Why the queue waits; empty when it does not. */
  reason: string;
}

export interface RemoteWorktreeSnapshot {
  /** Commit the worktree started from; absent until the worktree exists. */
  base?: string;
  missing?: boolean;
  /** The changes of a missing worktree were saved. */
  snapshot?: boolean;
}

export interface RemoteConversationSnapshot {
  id: string;
  title: string;
  projectId: string | null;
  cwd: string;
  activeAgent: string;
  activeModel: string;
  activeEffort?: string;
  permission?: string;
  /** False while the chat follows its project or the host settings. */
  permissionOverride?: boolean;
  /** Antigravity runs without local tools, so it cannot ask first. */
  remote?: boolean;
  running: boolean;
  updatedAt: number;
  messages: RemoteMessageSnapshot[];
  checklist: RemoteChecklistItem[];
  /** False while the host has not read the history yet, or failed to. */
  loaded: boolean;
  loadError?: string;
  /** Older messages exist on the host but were left out of this snapshot. */
  truncated?: boolean;
  queue?: RemoteQueueSnapshot;
  worktree?: RemoteWorktreeSnapshot;
}

/** Most messages one snapshot may carry. */
export const MAX_SNAPSHOT_MESSAGES = 80;
/** Messages sent first, so a chat opens quickly on a slow connection. */
export const INITIAL_SNAPSHOT_MESSAGES = 20;
const MAX_STEPS_PER_MESSAGE = 120;
const MAX_TEXT_CHARS = 32_000;
const MAX_DETAIL_CHARS = 1_200;
const MAX_DIFF_LINES = 80;
export const MAX_DIFF_LINE_CHARS = 300;
const MAX_INFO_FILES = 40;

export function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function normalizeTodoStatus(raw: unknown): RemoteChecklistItem['status'] {
  if (raw === 'completed' || raw === 'done' || raw === 'x') return 'done';
  if (raw === 'in_progress' || raw === 'active' || raw === 'running' || raw === '~') return 'in_progress';
  return 'pending';
}

function extractTodosFromStep(step: AgentStep): RemoteChecklistItem[] {
  const info = step.info as Record<string, unknown> | undefined;
  const rawTodos = info && Array.isArray(info.todos)
    ? info.todos
    : info && Array.isArray(info.items)
      ? info.items
      : null;
  if (!rawTodos) return [];
  const items: RemoteChecklistItem[] = [];
  rawTodos.forEach((entry, index) => {
    if (!entry || typeof entry !== 'object') return;
    const rec = entry as Record<string, unknown>;
    const text = typeof rec.content === 'string'
      ? rec.content
      : typeof rec.text === 'string'
        ? rec.text
        : typeof rec.title === 'string'
          ? rec.title
          : '';
    if (!text.trim()) return;
    const id = typeof rec.id === 'string' && rec.id.trim() ? rec.id : `${step.id}:todo:${index}`;
    items.push({ id, text: truncate(text.trim(), 240), status: normalizeTodoStatus(rec.status) });
  });
  return items;
}

function snapshotInfo(info: StepInfo | undefined): StepInfo | undefined {
  if (!info) return undefined;
  const diff = Array.isArray(info.diff) ? info.diff : [];
  const shownDiff = diff.slice(0, MAX_DIFF_LINES);
  const diffTruncated = diff.length > MAX_DIFF_LINES
    || shownDiff.some(line => line.length > MAX_DIFF_LINE_CHARS || /^@… \d+ baris lagi$/.test(line));
  return {
    op: info.op,
    ...(info.path ? { path: truncate(info.path, 260) } : {}),
    ...(typeof info.added === 'number' ? { added: info.added } : {}),
    ...(typeof info.removed === 'number' ? { removed: info.removed } : {}),
    ...(shownDiff.length ? { diff: shownDiff.map(line => truncate(line, MAX_DIFF_LINE_CHARS)) } : {}),
    ...(diffTruncated ? { diffTruncated: true } : {}),
    ...(info.command ? { command: truncate(info.command, MAX_DETAIL_CHARS) } : {}),
    ...(Array.isArray(info.files) && info.files.length
      ? { files: info.files.slice(0, MAX_INFO_FILES).map(file => ({ ...file, path: truncate(file.path, 260) })) } : {}),
    ...(Array.isArray(info.todos) && info.todos.length
      ? { todos: info.todos.slice(0, 60).map(todo => ({ ...todo, text: truncate(String(todo.text ?? ''), 240) })) } : {}),
  };
}

function snapshotStep(step: AgentStep): RemoteStepSnapshot {
  const info = step.info as Record<string, unknown> | undefined;
  const todos = extractTodosFromStep(step);
  const boundedInfo = snapshotInfo(step.info);
  const file = typeof info?.path === 'string'
    ? info.path
    : typeof info?.file === 'string'
      ? info.file
      : undefined;
  const added = typeof info?.added === 'number' && Number.isFinite(info.added) ? info.added : undefined;
  const removed = typeof info?.removed === 'number' && Number.isFinite(info.removed) ? info.removed : undefined;
  return {
    id: step.id,
    ...(step.key ? { key: step.key } : {}),
    kind: step.kind,
    title: truncate(step.title || '', 240),
    detail: truncate(step.detail || '', MAX_DETAIL_CHARS),
    state: step.state,
    ...(typeof step.textOffset === 'number' ? { textOffset: step.textOffset } : {}),
    ...(step.background ? { background: true } : {}),
    ...(step.output ? { output: true } : {}),
    ...(added !== undefined ? { added } : {}),
    ...(removed !== undefined ? { removed } : {}),
    ...(file ? { file: truncate(file, 260) } : {}),
    ...(todos.length > 0 ? { todos } : {}),
    ...(boundedInfo ? { info: boundedInfo } : {}),
  };
}

function snapshotMessage(msg: ChatMessage): RemoteMessageSnapshot {
  const rawSteps = Array.isArray(msg.steps) ? msg.steps.slice(-MAX_STEPS_PER_MESSAGE) : [];
  const steps = rawSteps.map(snapshotStep);
  const checklist = steps.reduce<RemoteChecklistItem[]>((acc, s) => (s.todos?.length ? s.todos : acc), []);
  const approvals = Array.isArray(msg.approvals)
    ? msg.approvals.map(a => ({
      id: a.id,
      tool: a.tool,
      ...(a.path ? { path: truncate(a.path, 260) } : {}),
      ...(a.detail ? { detail: truncate(a.detail, 600) } : {}),
      write: Boolean(a.write),
      // The remote card only needs the marker; the shown text stays the filtered detail.
      ...(a.sandboxExit ? { sandboxExit: { command: truncate(a.detail ?? '', 600) } } : {}),
    }))
    : [];
  return {
    id: msg.id,
    role: msg.role,
    createdAt: msg.createdAt,
    text: truncate(msg.text ?? '', MAX_TEXT_CHARS),
    ...(typeof msg.answerOffset === 'number' ? { answerOffset: msg.answerOffset } : {}),
    ...(msg.agent ? { agent: msg.agent } : {}),
    ...(msg.model ? { model: msg.model } : {}),
    ...(msg.status ? { status: msg.status } : {}),
    ...(typeof msg.startedAt === 'number' ? { startedAt: msg.startedAt } : {}),
    ...(typeof msg.durationMs === 'number' ? { durationMs: msg.durationMs } : {}),
    ...(msg.activity ? { activity: msg.activity } : {}),
    ...(msg.notes?.length ? { notes: msg.notes.slice(-10).map(n => truncate(n, 300)) } : {}),
    ...(msg.managedArtifacts ? { managedArtifacts: true } : {}),
    ...(msg.error ? { error: { ...(msg.error.code ? { code: msg.error.code } : {}), message: truncate(msg.error.message, 500) } } : {}),
    ...(msg.role === 'assistant' && msg.status === 'error' && msg.error && msg.error.code !== MISSING_SESSION_CODE
      ? { canRetry: true } : {}),
    ...(steps.length > 0 ? { steps } : {}),
    ...(checklist.length > 0 ? { checklist } : {}),
    ...(approvals.length > 0 ? { approvals } : {}),
    ...(msg.effort ? { effort: msg.effort } : {}),
    ...(msg.usage ? { usage: msg.usage } : {}),
    ...(msg.question ? { question: msg.question } : {}),
    ...(msg.kind ? { kind: msg.kind } : {}),
    ...(msg.fromAgent ? { fromAgent: msg.fromAgent } : {}),
    ...(msg.toAgent ? { toAgent: msg.toAgent } : {}),
    ...(msg.toModel ? { toModel: msg.toModel } : {}),
    ...(msg.summary ? { summary: truncate(msg.summary, 4_000) } : {}),
  };
}

function snapshotWorktree(conv: Conversation): RemoteWorktreeSnapshot | undefined {
  if (conv.worktree) {
    return {
      base: conv.worktree.base,
      ...(conv.worktreeMissing ? { missing: true } : {}),
      ...(conv.worktreeMissing && conv.worktreeSnapshot ? { snapshot: true } : {}),
    };
  }
  return conv.workdirMode === 'worktree' && !conv.messages.length ? {} : undefined;
}

/** Build a bounded, JSON-safe snapshot of a conversation keeping step order and identity intact. */
export function buildConversationSnapshot(
  conv: Conversation,
  limit: number = INITIAL_SNAPSHOT_MESSAGES,
  queue?: RemoteQueueSnapshot,
): RemoteConversationSnapshot {
  const count = Math.min(MAX_SNAPSHOT_MESSAGES, Math.max(1, Math.trunc(limit)));
  const worktree = snapshotWorktree(conv);
  const recent = conv.messages.slice(-MAX_SNAPSHOT_MESSAGES).map(snapshotMessage);
  const messages = recent.slice(-count);
  // The current checklist may sit in a message older than the ones sent.
  const latestChecklist = [...recent].reverse().find(m => m.checklist && m.checklist.length > 0)?.checklist ?? [];
  return {
    id: conv.id,
    title: conv.title || 'Percakapan',
    projectId: conv.projectId ?? null,
    cwd: conv.cwd || '',
    activeAgent: conv.activeAgent,
    activeModel: conv.activeModel || '',
    activeEffort: conv.activeEffort,
    permission: conv.activePermission,
    permissionOverride: Boolean(conv.permissionOverride),
    running: Boolean(conv.running),
    updatedAt: conv.updatedAt,
    messages,
    checklist: latestChecklist,
    loaded: conv.loaded,
    ...(conv.loadError ? { loadError: conv.loadError } : {}),
    ...(conv.messages.length > count ? { truncated: true } : {}),
    ...(queue ? { queue } : {}),
    ...(worktree ? { worktree } : {}),
  };
}

/** Extract the final assistant text segment using answerOffset when present. */
export function getFinalAssistantText(msg: Pick<RemoteMessageSnapshot, 'text' | 'answerOffset'>): string {
  const text = msg.text ?? '';
  if (typeof msg.answerOffset === 'number' && msg.answerOffset > 0 && msg.answerOffset <= text.length) {
    return text.slice(msg.answerOffset).trimStart();
  }
  return text;
}
