// Splits a long run of agent steps into consecutive activities: exploring, changing files, running.
// The same rules serve Claude Code, Codex and Antigravity; Codex reads files through the shell,
// so read-only commands count as exploring too.

import type { AgentStep } from './state.js';

export type StepActivity = 'explore' | 'change' | 'run';

/** A run with at most this many steps stays one plain list. */
export const MAX_PLAIN_STEPS = 8;

const SHELL_WRAPPER = /^\S*\b(?:zsh|bash|sh)\s+-l?c\s+(["']?)([\s\S]*)\1$/;
const READ_COMMANDS = new Set(['cat', 'head', 'tail', 'nl', 'less', 'ls', 'tree', 'find', 'fd', 'grep', 'egrep', 'rg',
  'wc', 'stat', 'file', 'du', 'which', 'sed', 'awk', 'sort', 'uniq', 'cut', 'jq', 'diff']);
const READ_GIT = new Set(['status', 'log', 'diff', 'show', 'grep', 'blame', 'ls-files', 'ls-tree', 'rev-parse', 'merge-base']);
/** Say nothing about the activity by themselves. */
const NEUTRAL_COMMANDS = new Set(['cd', 'pwd', 'echo', 'printf', 'true', 'set']);
const LOOKUP_TOOLS = /web_?search|view_image/i;
/** Bookkeeping the agent does between real steps, e.g. Antigravity's update_steps. */
const NEUTRAL_TOOLS = /update_steps|manage_task|plan_mode/i;
const WRITING_FLAGS = /\s(?:-i\S*|--in-place\S*|-delete|-exec(?:dir)?|-ok|-fprint\S*|--output(?:=\S*)?)(?=\s|$)/;

/**
 * The command itself, without the `/bin/zsh -lc '…'` around it that Codex reports.
 * @param command
 */
export function shellCommand(command: string): string {
  const match = SHELL_WRAPPER.exec(command.trim());
  if (!match) return command;
  const [, quote, inner] = match;
  // A long command is stored cut off, without its closing quote.
  if (!quote) return inner.replace(/^["']/, '');
  return quote === '"' ? inner.replace(/\\(["\\$`])/g, '$1') : inner.replace(/'(?:"'"|\\')'/g, "'");
}

/**
 * Whether a shell command only looks at files. Used for display only, so unknown commands count as running.
 * @param command
 */
export function isReadCommand(command: string): boolean {
  const inner = shellCommand(command)
    // Quoted text may contain separators or `>`; it never decides the activity.
    .replace(/'[^']*'|"(?:\\.|[^"\\])*"/g, 'Q')
    .replace(/\d?>\s*(?:&\d|\/dev\/null)/g, ' ');
  if (/>|<<|\$\(|`/.test(inner)) return false;
  let reads = false;
  for (const part of inner.split(/&&|\|\||[;|\n]/)) {
    const words = part.trim().split(/\s+/);
    const name = words[0].split('/').at(-1);
    if (!name || NEUTRAL_COMMANDS.has(name)) continue;
    if (name === 'git') {
      const sub = words.slice(1).find((word: string, index: number, all: string[]) => !word.startsWith('-') && all[index - 1] !== '-C');
      if (!READ_GIT.has(sub ?? '')) return false;
    } else if (!READ_COMMANDS.has(name) || (/^(?:sed|find|sort)$/.test(name) && WRITING_FLAGS.test(part))) return false;
    reads = true;
  }
  return reads;
}

/** Steps are replaced, never mutated, when they change. */
const known = new WeakMap<AgentStep, StepActivity | null>();

/**
 * Activity of one step, or null when it does not start a new one (thinking, bookkeeping, or details not known yet).
 * @param step
 */
export function stepActivity(step: AgentStep): StepActivity | null {
  if (!known.has(step)) known.set(step, readActivity(step));
  return known.get(step) ?? null;
}

function readActivity(step: AgentStep): StepActivity | null {
  const op = step.info?.op;
  const command = step.info?.command;
  if (op === 'read' || op === 'search') return 'explore';
  if (op === 'edit' || op === 'create' || op === 'delete') return 'change';
  if (command) return isReadCommand(command) ? 'explore' : 'run';
  if (step.kind === 'tool') {
    return LOOKUP_TOOLS.test(step.title) ? 'explore' : NEUTRAL_TOOLS.test(step.title) ? null : 'run';
  }
  if (step.kind === 'command' && step.state !== 'running') return 'run';
  return null;
}

/**
 * Consecutive runs of the same activity, in the original order. A lone step joins the activity after
 * it, so an agent that alternates on every step does not get one fold per step. Each boundary depends
 * only on earlier steps: runs that are already on screen keep their steps while new ones stream in.
 * @param steps
 */
export function splitByActivity(steps: AgentStep[]): AgentStep[][] {
  if (steps.length <= MAX_PLAIN_STEPS) return [steps];
  const runs: AgentStep[][] = [];
  let current: StepActivity | null = null;
  for (const step of steps) {
    const activity = stepActivity(step);
    let last = runs.at(-1);
    if (!last || (activity && current && activity !== current && last.length > 1)) {
      last = [];
      runs.push(last);
    }
    if (activity) current = activity;
    last.push(step);
  }
  return runs;
}
