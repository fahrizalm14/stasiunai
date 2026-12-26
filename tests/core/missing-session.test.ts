import { expect, test } from 'bun:test';
import { failureEvents } from '../../src/core/agents/common.js';
import type { AgentEvent, AgentId } from '../../src/core/types.js';
import { isMissingSessionError, MISSING_SESSION_CODE } from '../../src/core/agents/missing-session.js';
import { parseLine as parseClaude } from '../../src/core/agents/claude.js';
import { parseLine as parseAgy } from '../../src/core/agents/agy.js';

// Fixtures captured from the real CLIs by resuming an id that does not exist (no prompt was sent).
const SID = '00000000-0000-4000-8000-000000000000';

// claude -p --output-format stream-json --verbose --resume <id>
const CLAUDE_RESULT = JSON.stringify({
  type: 'result', subtype: 'error_during_execution', duration_ms: 0, is_error: true, num_turns: 0,
  session_id: SID, total_cost_usd: 0, permission_denials: [],
  errors: [`No conversation found with session ID: ${SID}`],
  startup_failure_reason: 'resume_target_not_found', result_index: 0,
});

// codex exec resume <id> --json: the failure reaches the app through stderr, with exit code 1.
const CODEX_STDERR = `Error: thread/resume: thread/resume failed: no rollout found for thread id ${SID} (code -32600)`;

// agy -p=... --output-format stream-json --conversation=<id>
const AGY_RESULT = JSON.stringify({
  event: 'result',
  result: {
    conversation_id: SID, status: 'ERROR', response: '', error: `conversation "${SID}" not found`,
    duration_seconds: 0.000222774, num_turns: 0, finished_reason: 'error',
  },
});

const errorCodes = (events: AgentEvent[]) => events.filter(event => event.type === 'error').map(event => event.code);

test('the Claude Code resume failure is recognized as a missing session', () => {
  const events = parseClaude(CLAUDE_RESULT, {});
  expect(errorCodes(events)).toEqual([MISSING_SESSION_CODE]);
  const error = events.find(event => event.type === 'error');
  expect(error?.type === 'error' ? error.message : undefined).toContain('No conversation found with session ID');
  expect(events.at(-1)).toEqual({ type: 'done', status: 'error' });
});

test('the Codex resume failure is recognized from its stderr message', () => {
  const [event] = failureEvents('codex', { message: CODEX_STDERR });
  expect(event?.type === 'error' ? event.code : undefined).toBe(MISSING_SESSION_CODE);
  expect(event?.type === 'error' ? event.message : undefined).toContain(`no rollout found for thread id ${SID}`);
});

test('the Antigravity resume failure is recognized as a missing session', () => {
  const events = parseAgy(AGY_RESULT, {});
  expect(errorCodes(events)).toEqual([MISSING_SESSION_CODE]);
  expect(events.at(-1)).toEqual({ type: 'done', status: 'error' });
  expect(isMissingSessionError('agy', `Session not found: ${SID}`)).toBe(true);
});

test('patterns are agent-specific', () => {
  expect(isMissingSessionError('claude', CODEX_STDERR)).toBe(false);
  expect(isMissingSessionError('codex', `No conversation found with session ID: ${SID}`)).toBe(false);
  expect(isMissingSessionError('agy', CLAUDE_RESULT)).toBe(false);
});

test('transient failures keep their own code and never start a new session', () => {
  const transient: Array<[AgentId, { code?: string; message: string }]> = [
    ['claude', { code: 'api_error', message: 'API Error: 529 Overloaded' }],
    ['codex', { message: 'stream disconnected before completion: connection reset' }],
    ['agy', { code: 'ETIMEDOUT', message: 'request timed out' }],
    ['claude', { code: 'EPERM', message: 'Permission denied for write to /etc' }],
  ];
  for (const [agent, source] of transient) {
    const [event] = failureEvents(agent, source);
    expect(event?.type === 'error' ? event.code : undefined).not.toBe(MISSING_SESSION_CODE);
  }
});
