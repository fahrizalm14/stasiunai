// Shapes of the log lines that more than one place writes.
import { appLog, errorFields, type Logger } from './logger.js';
import { redactMessage } from './redact.js';

export interface TurnRef {
  chatId: string;
  turnId: string;
  agent: string;
}

export interface TurnOutcome {
  status?: string | null | undefined;
  durationMs: number;
  error?: { code?: string | undefined; message?: string | undefined } | null | undefined;
  /** What was thrown, when the turn failed on an exception rather than an agent event. */
  thrown?: unknown;
}

/** One line per finished turn. `omit` holds the prompt, so an error that echoes it stays clean. */
export function logTurnEnd(ref: TurnRef, outcome: TurnOutcome, omit: readonly string[], log: Logger = appLog): void {
  const fields = { ...ref, durationMs: outcome.durationMs };
  if (outcome.status === 'done') return log.info('turn', 'turn-done', fields);
  if (outcome.status === 'stopped') return log.info('turn', 'turn-stopped', fields);
  const stack = outcome.thrown === undefined ? undefined : errorFields(outcome.thrown, omit).stack;
  log.error('turn', 'turn-failed', {
    ...fields,
    code: outcome.error?.code ?? 'EUNKNOWN',
    message: redactMessage(outcome.error?.message, omit),
    stack,
  });
}

export interface TurnContext {
  /** False when the user turned off carrying earlier chat and tool output. */
  enabled: boolean;
  resumed: boolean;
  model?: string | null | undefined;
  /** Estimated size of what the app sent, or null when nothing was sent. */
  sent: { total: number; parts: Record<'instructions' | 'context' | 'extensions' | 'device' | 'request' | 'session', number> } | null;
  usage?: object | null | undefined;
}

const USAGE_FIELDS = ['inputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'outputTokens', 'contextTokens'] as const;

/** Sizes only: how much app context one turn carried and what the CLI reported using. */
export function logTurnContext(ref: TurnRef, context: TurnContext, log: Logger = appLog): void {
  const { sent } = context;
  const usage = (context.usage ?? {}) as Record<string, unknown>;
  const reported = Object.fromEntries(USAGE_FIELDS.flatMap(key => (typeof usage[key] === 'number' ? [[key, usage[key]]] : [])));
  log.info('turn', 'turn-context', {
    ...ref,
    model: context.model ?? undefined,
    contextMode: context.enabled ? 'on' : 'off',
    sessionMode: context.resumed ? 'resumed' : 'new',
    ...(sent ? {
      sentTotal: sent.total, sentInstructions: sent.parts.instructions, sentContext: sent.parts.context,
      sentExtensions: sent.parts.extensions, sentDevice: sent.parts.device, sentRequest: sent.parts.request,
      sentSession: sent.parts.session,
    } : {}),
    ...reported,
  });
}

/** Records uncaught errors and failed promises of one page, redacted. */
export function captureGlobalErrors(target: Pick<Window, 'addEventListener'>, log: Logger = appLog): void {
  target.addEventListener('error', event => {
    const { error, message } = event as ErrorEvent;
    log.error('ui', 'ui-error', errorFields(error ?? message));
  });
  target.addEventListener('unhandledrejection', event => {
    log.error('ui', 'unhandled-rejection', errorFields((event as PromiseRejectionEvent).reason));
  });
}
