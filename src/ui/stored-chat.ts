import { createConversation, isEmptyDraft, nextId } from './state.js';
import type { AgentId, AppState, ChatMessage, Conversation, EffortLevel } from './state.js';
import { limitStepDetail, pickUsage } from '../core/agents/common.js';
import { sanitizeStepInfo } from '../core/step-info.js';
import { restoreSnapshot } from '../core/mcp/snapshot.js';
import { readPlanBlocks } from '../core/plans.js';
import { restoreTurnOutcome } from './turn-outcome.js';
import type { ConversationRecord, MessageRecord } from '../core/store/records.js';

/**
 * Convert a stored SQLite message row into a UI ChatMessage.
 * Rows come from the store, which already validates steps and usage before they reach the UI.
 */
export function mapStoredMessage(row: MessageRecord): ChatMessage {
  const role = row.role === 'user' ? 'user' : 'assistant';
  if (role === 'user') {
    return {
      id: String(row.id || nextId('usr')),
      role: 'user',
      createdAt: Number(row.createdAt ?? Date.now()),
      text: typeof row.text === 'string' ? row.text : '',
    };
  }

  // A turn still streaming in storage lost its process when the window closed or reloaded.
  // Stored statuses use the same enum the store writes, so the cast only names that enum.
  const status = (row.status === 'streaming' || row.status === 'interrupted' ? 'interrupted'
    : row.status === 'blocked' ? 'done' : row.status ?? 'done') as ChatMessage['status'];
  const rawSteps = Array.isArray(row.steps) ? row.steps : [];
  const steps = rawSteps.map((step) => {
    const info = sanitizeStepInfo(step?.info);
    const app = restoreSnapshot(step?.app);
    const backgroundInterrupted = step?.background === true
      && (step.backgroundInterrupted === true || step.state === 'running');
    return {
      id: String(step?.id || nextId('step')),
      kind: step?.kind || 'tool',
      title: String(step?.title || 'Langkah'),
      detail: limitStepDetail(step?.kind || 'tool', String(step?.detail || '')),
      state: String(backgroundInterrupted || (step?.state === 'running' && ['stopped', 'error', 'interrupted'].includes(status ?? ''))
        ? 'error' : step?.state || 'done'),
      textOffset: Number.isSafeInteger(step?.textOffset) ? step.textOffset : undefined,
      ...(step?.output === true ? { output: true } : {}),
      ...(step?.background === true ? { background: true } : {}),
      ...(backgroundInterrupted ? { backgroundInterrupted: true } : {}),
      ...(info ? { info } : {}),
      ...(app ? { app } : {}),
    };
  });

  const usage = pickUsage(row.usage);
  const text = typeof row.text === 'string' ? row.text : '';

  // Older versions could save a final textual update while leaving the checklist stale.
  const checklist = steps.findLast(step => step.info?.op === 'todo' && step.info.todos?.length);
  if (status === 'done' && checklist?.info && text.length > (checklist.textOffset ?? 0)) {
    const previous = checklist.info.todos ?? [];
    const { todos } = readPlanBlocks(text, checklist.textOffset ?? 0, false, previous, true);
    if (todos?.length === previous.length && todos.every((item, i) => item.text === previous[i].text
      && (previous[i].status !== 'completed' || item.status === 'completed'))
      && todos.some((item, i) => item.status === 'completed' && previous[i].status !== 'completed')) {
      checklist.info.todos = previous.map((item, i) => todos[i].status === 'completed'
        ? { ...item, status: 'completed' } : item);
      checklist.detail = JSON.stringify({ todos: checklist.info.todos });
    }
  }

  return restoreTurnOutcome<ChatMessage>({
    id: String(row.id || nextId('ast')),
    role: 'assistant',
    createdAt: Number(row.createdAt ?? Date.now()),
    text,
    ...(Number.isSafeInteger(row.answerOffset) ? { answerOffset: row.answerOffset } : {}),
    agent: (row.agent || 'claude') as AgentId,
    model: row.model || '',
    effort: (row.effort || undefined) as EffortLevel | undefined,
    steps,
    usage,
    status,
    error: status === 'error' ? { message: 'Permintaan sebelumnya gagal.' }
      : status === 'interrupted' ? { code: 'Terputus', message: 'Giliran terputus karena aplikasi ditutup atau dimuat ulang. '
        + 'File mungkin sudah berubah sebagian; jalankan ulang hanya jika perlu.' } : null,
  }, row.meta);
}

/** The columns the UI reads from a stored conversation row. */
type StoredConversationRow = Pick<ConversationRecord,
  'id' | 'projectId' | 'title' | 'pinned' | 'archived' | 'createdAt' | 'updatedAt' | 'gitBaseHead' | 'folderPath'
  | 'worktreePath' | 'worktreeBase' | 'worktreeRepo'>;

/**
 * Map a stored conversation metadata row into a UI Conversation, preserving live in-memory fields.
 */
export function mapStoredConversation(row: StoredConversationRow, existing?: Conversation): Conversation {
  if (existing) {
    existing.projectId = row.projectId ?? null;
    existing.title = row.title || existing.title;
    existing.pinned = Boolean(row.pinned);
    existing.archived = Boolean(row.archived);
    existing.createdAt = Number(row.createdAt ?? existing.createdAt);
    existing.updatedAt = Math.max(existing.updatedAt, Number(row.updatedAt ?? 0));
    existing.persisted = true;
    existing.chatBaseHead = row.gitBaseHead ?? existing.chatBaseHead ?? null;
    applyWorktree(existing, row);
    return existing;
  }

  return applyWorktree(createConversation({
    id: String(row.id),
    projectId: row.projectId ?? null,
    ...(row.folderPath ? { cwd: row.folderPath } : {}),
    title: row.title || 'Percakapan baru',
    pinned: Boolean(row.pinned),
    archived: Boolean(row.archived),
    chatBaseHead: row.gitBaseHead ?? null,
    persisted: true,
    loaded: false,
    createdAt: Number(row.createdAt ?? Date.now()),
    updatedAt: Number(row.updatedAt ?? Date.now()),
  }), row);
}

/**
 * A chat with its own worktree works in that folder for CLI, Terminal, Changes, and Artifacts.
 */
export function applyWorktree(
  conv: Conversation,
  row: Partial<Pick<ConversationRecord, 'worktreePath' | 'worktreeBase' | 'worktreeRepo' | 'folderPath' | 'projectId'>> | null | undefined,
): Conversation {
  if (row?.worktreePath && row.worktreeBase && row.worktreeRepo) {
    conv.worktree = { path: row.worktreePath, base: row.worktreeBase, repo: row.worktreeRepo };
    conv.cwd = row.worktreePath;
  } else if (row && 'worktreePath' in row) {
    conv.worktree = null;
  }
  // A folder chosen for an imported or moved chat outlives the reload; projects still own their folder.
  if (!conv.worktree && row?.folderPath && !row.projectId) conv.cwd = row.folderPath;
  return conv;
}

export function getVisibleConversations(state: Pick<AppState, 'conversations' | 'visibleConversationIds'>): Conversation[] {
  const byId = new Map(state.conversations.map(conv => [conv.id, conv]));
  const stored = state.visibleConversationIds;
  const storedIds = new Set(stored);

  // Use SQLite's order for ties and include live/local conversations not yet in the snapshot.
  const candidates = stored === null
    ? state.conversations
    : [
      ...stored.map(id => byId.get(id)).filter((conv): conv is Conversation => Boolean(conv)),
      ...state.conversations.filter(conv =>
        (!conv.persisted || conv.running || conv.localHistory || conv.loaded) &&
        !storedIds.has(conv.id)),
    ];

  return candidates
    .filter(conv => !conv.archived && !isEmptyDraft(conv))
    .sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt - a.updatedAt);
}
