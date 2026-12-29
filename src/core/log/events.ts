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
