import { t } from '../core/i18n/index.js';
import { isReadCommand } from './step-activity.js';
import type { AgentStep } from './state.js';
// Pure helpers that turn recorded agent steps into chat summaries:
// "Mengedit 3 file, menjalankan 2 perintah, 197 pengujian lulus", +/− totals and changed-file lists.

export interface FileChange {
  path: string;
  op: 'edit' | 'create' | 'delete';
  added: number;
  removed: number;
}

export interface TestResult {
  passed: number;
  skipped: number;
  failed: number;
}

const TEST_COMMAND = /\b(test|tests|jest|vitest|pytest|mocha|spec|rspec|phpunit)\b/i;

/**
 * Parse pass/skip/fail counts from test runner output (bun, jest, vitest, pytest, mocha).
 * @param output
 */
export function parseTestResult(output: string): TestResult | null {
  if (!output) return null;
  const last = (pattern: RegExp): number => {
    const matches = [...output.matchAll(pattern)];
    return matches.length ? Number(matches.at(-1)?.[1]) : 0;
  };
  const passed = last(/(\d+)\s+(?:pass|passed|passing)\b/gi);
  const failed = last(/(\d+)\s+(?:fail|failed|failing)\b/gi);
  const skipped = last(/(\d+)\s+(?:skip|skipped|pending|todo)\b/gi);
  if (!passed && !failed) return null;
  return { passed, skipped, failed };
}

/**
 * Test counts for a command step, or null when it is not a recognisable test run.
 * @param step
 */
export function testResultForStep(step: AgentStep): TestResult | null {
  if (step.kind !== 'command' || step.state === 'running') return null;
  const command = step.info?.command ?? step.title;
  if (!TEST_COMMAND.test(command)) return null;
  return parseTestResult(step.detail);
}

/**
 * Files changed by the given steps, merged per path in first-touch order.
 * @param steps
 */
export function changedFiles(steps: AgentStep[]): FileChange[] {
  const files = new Map<string, FileChange>();
  for (const step of steps) {
    if (step.state === 'error') continue;
    const info = step.info;
    if (!info) continue;
    const entries: FileChange[] = info.files?.length === 1
      ? [{ path: info.files[0].path, op: info.files[0].op, added: info.added ?? 0, removed: info.removed ?? 0 }]
      : info.files?.length ? info.files.map(({ path, op, added, removed }) => ({ path, op, added: added ?? 0, removed: removed ?? 0 }))
      : info.path && ['edit', 'create', 'delete'].includes(info.op)
        ? [{ path: info.path, op: info.op as FileChange['op'], added: info.added ?? 0, removed: info.removed ?? 0 }] : [];
    for (const entry of entries) {
      const previous = files.get(entry.path);
      if (!previous) {
        files.set(entry.path, { ...entry });
        continue;
      }
      previous.added += entry.added;
      previous.removed += entry.removed;
      if (entry.op === 'delete') previous.op = 'delete';
      else if (previous.op === 'delete') previous.op = 'edit';
    }
  }
  return [...files.values()];
}

/** @param files */
export function totals(files: FileChange[]): { added: number, removed: number } {
  return files.reduce((sum, file) => ({ added: sum.added + file.added, removed: sum.removed + file.removed }),
    { added: 0, removed: 0 });
}

/**
 * One-line Indonesian summary of a run of steps.
 * @param steps
 * @param files
 * @param nameReads Count shell commands that only read apart from the other commands.
 */
export function summarizeSteps(steps: AgentStep[], files: FileChange[] = changedFiles(steps), nameReads = false): string {
  const edited = files.filter(file => file.op === 'edit').length;
  const created = files.filter(file => file.op === 'create').length;
  const deleted = files.filter(file => file.op === 'delete').length;
  const read = new Set<string>();
  let searches = 0;
  let commands = 0;
  let readCommands = 0;
  let thinking = 0;
  let other = 0;
  let failedSteps = 0;
  const tests = { passed: 0, skipped: 0, failed: 0, runs: 0 };
  for (const step of steps) {
    if (step.state === 'error') failedSteps += 1;
    const op = step.info?.op;
    const result = testResultForStep(step);
    if (result) {
      tests.runs += 1;
      // Repeated runs re-count the same suite; the latest run is the one that matters.
      tests.passed = result.passed;
      tests.skipped = result.skipped;
      tests.failed = result.failed;
    } else if (nameReads && step.info?.command && isReadCommand(step.info.command)) readCommands += 1;
    else if (step.kind === 'command' || op === 'command') commands += 1;
    else if (op === 'read' && step.info?.path) read.add(step.info.path);
    else if (op === 'search') searches += 1;
    else if (step.kind === 'thinking') thinking += 1;
    else if (!['edit', 'create', 'delete', 'todo'].includes(op ?? '')) other += 1;
  }

  const parts: string[] = [];
  if (edited) parts.push(t('chat.summary.0', { count: edited }));
  if (created) parts.push(t('chat.summary.1', { count: created }));
  if (deleted) parts.push(t('chat.summary.2', { count: deleted }));
  if (read.size) parts.push(t('chat.summary.3', { count: read.size }));
  if (searches) parts.push(t('chat.summary.4', { count: searches }));
  if (readCommands) parts.push(t('chat.summary.12', { count: readCommands }));
  if (commands) parts.push(t('chat.summary.5', { count: commands }));
  if (tests.runs) {
    parts.push(tests.failed ? t('chat.summary.6', { count: tests.failed }) : t('chat.summary.7', { count: tests.passed }));
  }
  if (!parts.length) {
    if (thinking && !other) parts.push(t('chat.summary.8'));
    else parts.push(t('chat.summary.9', { count: steps.length }));
  } else if (other) {
    parts.push(t('chat.summary.10', { count: other }));
  }
  if (failedSteps && !tests.failed) parts.push(t('chat.summary.11', { count: failedSteps }));
  const text = parts.join(', ');
  return text[0].toUpperCase() + text.slice(1);
}

/**
 * Short path for display: relative to the conversation folder when inside it.
 * @param path
 * @param cwd
 */
export function displayPath(path: string, cwd = ''): string {
  const base = cwd.replace(/\/+$/, '');
  if (base && base !== '~' && path.startsWith(`${base}/`)) return path.slice(base.length + 1);
  return path;
}
