// Turn outcome after the agent finishes: permission block recovery and end-of-turn questions.

import { classifyPermissionBlock, planPermissionKind } from '../core/permission-block.js';
import { canGrantTurnMcp } from '../core/turn-mcp.js';
import { canGrantTurnNetwork, hasTurnConnectionFailure } from '../core/turn-network.js';
import { readQuestion } from '../core/questions.js';
import { MISSING_SESSION_CODE } from '../core/agents/missing-session.js';
import { asList, field, isList, isRecord, str } from '../core/untrusted.js';
import type { AgentId } from '../core/types.js';
import type { PermissionBlock } from '../core/permission-block.js';
import type { QuestionBody, QuestionItem } from '../core/questions.js';
import type { ChatMessage, MessageDenial } from './state.js';

const WEB_DENIAL_RE = /^(?:web_?fetch|web_?search|read_url(?:_content)?|search_web|fetch_?url|http_?get)$/i;
const WEB_DENIAL_TITLE_RE = /\b(?:search[ _-]web|web[ _-]search|web[ _-]fetch|read[ _-]url|fetch[ _-]url)\b/i;
const isWebDenial = (item: MessageDenial) => item?.web === true || WEB_DENIAL_RE.test(item?.tool ?? '') || WEB_DENIAL_TITLE_RE.test(item?.tool ?? '');

export interface MessageQuestion extends QuestionBody {
  /** 'answering' is set by the task queue while a reply is in flight. */
  status: 'pending' | 'answering' | 'answered' | 'dismissed';
  id?: string;
  answer?: string | null;
}

/** The turn a retry repeats, as saved with the message. */
export type RetryFields = NonNullable<ChatMessage['retryContext']>;

interface TurnContext {
  agent: string;
  prompt?: string;
  files?: string[];
  model?: string;
  effort?: string;
  permission?: string;
  cwd?: string;
}

interface TurnEnvironment {
  platformKind?: string;
  accessState?: string;
  protectWrites?: boolean;
  networkAccess?: boolean;
  mcpAccess?: boolean;
  withheldMcp?: string[];
}

/**
 * Decide blocked/question state for a finished assistant message. Mutates the message and returns
 * the metadata to persist with it, or null when there is nothing to record.
 */
export function applyTurnOutcome(message: ChatMessage, context: TurnContext, env: TurnEnvironment = {}) {
  const app = {
    ...(message.managedArtifacts ? { managedArtifacts: true } : {}),
    ...(Number.isSafeInteger(message.appActionStart) ? { appActionStart: message.appActionStart } : {}),
    ...(message.appActionError ? { appActionError: message.appActionError } : {}),
    ...(message.memoryAction ? { memoryAction: message.memoryAction } : {}),
  };
  // A web tool grant never requires raising the filesystem preset.
  const denials = message.denials ?? [];
  const otherDenials = denials.filter(item => !isWebDenial(item));
  const webDenied = otherDenials.length !== denials.length;
  const requestKind = message.status === 'done' ? planPermissionKind(message.text ?? '') : null;
  const blocked = classifyPermissionBlock({
    agent: context.agent, permission: context.permission ?? 'edit', denials: otherDenials,
    steps: message.steps ?? [], status: message.status ?? 'done', cwd: context.cwd,
    platformKind: env.platformKind, accessState: env.accessState,
    requested: requestKind === 'auto',
  });
  if (blocked) message.blocked = blocked;
  const auto = ['edit', 'workspace-write', 'full'].includes(context.permission ?? 'edit');
  const networkIssue = !auto && ['done', 'error'].includes(message.status ?? '')
    && (webDenied || requestKind === 'network' || hasTurnConnectionFailure(message))
    ? { canRetry: !env.networkAccess && canGrantTurnNetwork({ ...context, protectWrites: env.protectWrites }) }
    : null;
  if (networkIssue) message.networkIssue = networkIssue;
  // Plan asked for MCP: offer a retry with the enabled servers loaded, like the network grant. Models
  // often offer MCP in prose instead of the block, so a finished Plan turn that withheld enabled servers
  // also offers it (`auto`), ranked below a pending question in the dock.
  const canRetryMcp = !env.mcpAccess && canGrantTurnMcp(context);
  const mcpIssue = requestKind === 'mcp' ? { canRetry: canRetryMcp }
    : message.status === 'done' && canRetryMcp && env.withheldMcp?.length ? { canRetry: true, auto: true } : null;
  if (mcpIssue) message.mcpIssue = mcpIssue;
  // A question counts only when the turn ended normally; a failed turn keeps its block as text.
  const parsed = message.status === 'done' ? readQuestion(message.text ?? '') : null;
  if (parsed) {
    message.question = {
      id: crypto.randomUUID(), prompt: parsed.prompt, options: parsed.options,
      ...(parsed.multi ? { multi: true } : {}),
      ...(parsed.items && parsed.items.length > 1 ? { items: parsed.items } : {}),
      status: 'pending',
    };
  }
  // A stale session id or error explanation must survive a reload without a database migration.
  const sessionMissing = message.error?.code === MISSING_SESSION_CODE;
  const turnError = message.error && !sessionMissing
    ? {
      ...(message.error.code ? { code: String(message.error.code) } : {}),
      message: String(message.error.message ?? ''),
    }
    : null;
  const retryableFailure = ['error', 'stopped', 'interrupted'].includes(message.status ?? '');
  const needsRetry = blocked || networkIssue || mcpIssue || parsed || sessionMissing || Boolean(turnError) || retryableFailure;
  if (!needsRetry && !Object.keys(app).length) return null;
  const retry = needsRetry ? retryFields(context) : null;
  return {
    ...app,
    ...(blocked ? { blocked } : {}),
    ...(denials.length ? { denials } : {}),
    ...(networkIssue ? { networkIssue } : {}),
    ...(mcpIssue ? { mcpIssue } : {}),
    ...(sessionMissing ? { sessionMissing: { message: String(message.error?.message ?? '') } } : {}),
    ...(turnError ? { turnError } : {}),
    ...(parsed ? {
      question: {
        id: message.question?.id, prompt: parsed.prompt, options: parsed.options,
        ...(parsed.multi ? { multi: true } : {}),
        ...(parsed.items && parsed.items.length > 1 ? { items: parsed.items } : {}),
      },
    } : {}),
    // Recovery and follow-up turns need the original request after the chat is reopened.
    ...(retry ? { retry } : {}),
  };
}

/** Keep only serializable retry fields: no AbortSignal, session link, or attachment contents. */
export function retryFields(context: unknown = {}): RetryFields | null {
  if (!isRecord(context)) return null;
  const { prompt, files, agent, model, modelVariants, effort, permission, cwd } = context;
  if (typeof prompt !== 'string' || typeof agent !== 'string' || !agent) return null;
  const paths = asList(files).filter(path => typeof path === 'string').map(path => path.trim()).filter(Boolean);
  const variants = isRecord(modelVariants)
    ? Object.fromEntries(Object.entries(modelVariants).filter(([, value]) => typeof value === 'string' && value))
    : {};
  return {
    prompt, ...(paths.length ? { files: paths } : {}), agent: agent as AgentId, ...(str(model) ? { model: str(model) } : {}),
    ...(Object.keys(variants).length ? { modelVariants: variants } : {}),
    ...(str(effort) ? { effort: str(effort) } : {}),
    permission: (typeof permission === 'string' ? permission : 'edit') as RetryFields['permission'], cwd: str(cwd) || '~',
  };
}

function isDenial(value: unknown): value is MessageDenial {
  return isRecord(value) && typeof value.tool === 'string';
}

function isPermissionBlock(value: unknown): value is PermissionBlock {
  return isRecord(value) && typeof value.state === 'string';
}

function isMemoryAction(value: unknown): value is NonNullable<ChatMessage['memoryAction']> {
  return isRecord(value) && typeof value.status === 'string' && value.status !== '';
}

function restoredItem(item: unknown): QuestionItem {
  return {
    prompt: String(field(item, 'prompt') ?? ''),
    options: asList(field(item, 'options')).map(String),
    ...(field(item, 'multi') ? { multi: true } : {}),
  };
}

/** Restore outcome fields on a message read back from SQLite. `meta` is stored data, so each field is checked. */
export function restoreTurnOutcome<Message extends Partial<ChatMessage>>(message: Message, meta: unknown): Message {
  if (!isRecord(meta)) return message;
  const { appActionStart, appActionError, memoryAction, blocked, networkIssue, mcpIssue, sessionMissing, turnError, denials, question } = meta;
  if (meta.managedArtifacts === true) message.managedArtifacts = true;
  if (typeof appActionStart === 'number' && Number.isSafeInteger(appActionStart)) message.appActionStart = appActionStart;
  if (typeof appActionError === 'string') message.appActionError = appActionError;
  if (isMemoryAction(memoryAction)) message.memoryAction = memoryAction;
  if (isPermissionBlock(blocked)) {
    message.blocked = message.status === 'superseded' && blocked.state === 'blocked'
      ? { ...blocked, state: 'resolved' } : blocked;
  }
  if (networkIssue && message.status !== 'superseded') {
    message.networkIssue = { canRetry: field(networkIssue, 'canRetry') === true };
  }
  if (mcpIssue && message.status !== 'superseded') {
    message.mcpIssue = { canRetry: field(mcpIssue, 'canRetry') === true, ...(field(mcpIssue, 'auto') === true ? { auto: true } : {}) };
  }
  if (isRecord(sessionMissing)) {
    message.error = { code: MISSING_SESSION_CODE, message: String(sessionMissing.message ?? '') };
  } else if (isRecord(turnError) && (typeof turnError.message === 'string' || typeof turnError.code === 'string')) {
    const code = typeof turnError.code === 'string' && turnError.code ? turnError.code : undefined;
    const errMsg = typeof turnError.message === 'string' ? turnError.message : '';
    message.error = { ...(code ? { code } : {}), message: errMsg };
  }
  if (isList(denials)) message.denials = denials.filter(isDenial);
  if (isRecord(question) && question.prompt) {
    const items = asList(question.items);
    message.question = {
      ...(question.id ? { id: String(question.id) } : {}),
      ...restoredItem(question),
      ...(items.length > 1 ? { items: items.map(restoredItem) } : {}),
      status: 'pending',
    };
  }
  const retry = retryFields(meta.retry);
  if (retry) message.retryContext = retry;
  return message;
}
