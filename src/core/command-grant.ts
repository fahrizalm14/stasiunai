// Decides which shell commands stay inside writable folders or count as "similar" for chat-wide sandbox grants.
import { isInsidePath, normalizeAbsolutePath } from './scoped-files.js';
import type { SandboxExit } from './types.js';

// Metacharacters that can hide pipes, redirections, subshells, or extra statements.
const UNSAFE_GRANT = /[;|<>`$(){}\\\n\r]/;
const PLAIN_WORD = /^[\w@%+=:,./~-]+$/;
const GIT_FLAGS = new Set(['-u', '--set-upstream', '-q', '--quiet', '-v', '--verbose', '--progress', '--ff-only', '--rebase', '--tags']);
// Harmless for a local copy, but `git push --prune` deletes remote branches.
const PRUNE_FLAGS = new Set(['-p', '--prune']);
// Destructive or arbitrary-interpreter binaries are never blanket-granted inside an `&&` chain.
const UNCHAINABLE_BINS = new Set([
  'rm', 'rmdir', 'mv', 'dd', 'sudo', 'su', 'chmod', 'chown', 'chgrp',
  'kill', 'pkill', 'killall', 'sh', 'bash', 'zsh', 'dash', 'ksh', 'fish',
  'eval', 'exec', 'source', 'xargs', 'find', 'launchctl', 'diskutil',
]);
const GH_SAFE_ACTIONS: Record<string, ReadonlySet<string>> = {
  pr: new Set(['view', 'list', 'status', 'checks', 'diff', 'create']),
  issue: new Set(['view', 'list', 'status', 'create']),
  run: new Set(['view', 'list', 'watch']),
  repo: new Set(['view']),
};
const TEST_RUNNERS = new Set(['bun', 'npm', 'pnpm', 'yarn', 'cargo', 'go']);
const SCRIPT_RUNNERS = new Set(['bun', 'npm', 'pnpm', 'yarn']);

/** Codex and shell wrappers report the command inside a login shell call. */
export function unwrapShell(command: string): string {
  const match = command.match(/^(?:\/\S+\/)?(?:zsh|bash|sh) -l?c (?:'([^']*)'|"([^"\\$`]*)"|([\w./-]+))$/);
  return match ? (match[1] ?? match[2] ?? match[3] ?? '').trim() : command;
}

function resolveStepDir(target: string, currentDir: string): string {
  const clean = target.replace(/^(['"])(.*)\1$/, '$2').trim();
  if (!clean || clean === '~' || clean.startsWith('~/')) return '';
  if (clean.startsWith('/')) return normalizeAbsolutePath(clean);
  return currentDir ? normalizeAbsolutePath(`${currentDir}/${clean}`) : '';
}

/**
 * True when a shell command explicitly moves into (`cd`) or targets (`git -C`) a directory outside
 * `writableRoots`, so sandboxed Auto will not silently run it against another checkout.
 */
export function commandTargetsOutside(
  command: string,
  cwd: string | undefined,
  writableRoots: readonly (string | undefined)[],
): boolean {
  const roots = writableRoots.map(normalizeAbsolutePath).filter(Boolean);
  if (!roots.length) return false;
  const isOutside = (resolved: string) =>
    !resolved || !roots.some(root => resolved === root || isInsidePath(root, resolved));
  const body = unwrapShell(command.trim());
  if (!body) return false;
  let currentDir = normalizeAbsolutePath(cwd) || roots[0];
  if (isOutside(currentDir)) return true;
  for (const raw of body.split(/(?:&&|\|\||[;|\n\r])+/)) {
    const seg = raw.trim().replace(/^(?:[A-Za-z_]\w*=\S+\s+)+/, '');
    if (!seg) continue;
    const cdMatch = /^cd(?:\s+([^\s]+))?(?:\s|$)/.exec(seg);
    if (cdMatch) {
      const target = cdMatch[1];
      if (!target || target === '-') return true;
      const nextDir = resolveStepDir(target, currentDir);
      if (isOutside(nextDir)) return true;
      currentDir = nextDir;
      continue;
    }
    const gitCMatch = /^(?:\/\S+\/)?git\s+-C\s+([^\s]+)(?:\s|$)/.exec(seg);
    if (gitCMatch) {
      const repoDir = resolveStepDir(gitCMatch[1], currentDir);
      if (isOutside(repoDir)) return true;
    }
  }
  return false;
}

/** `git push|pull|fetch` in a known repo: the remote must match, the branch may differ. */
function gitKey(command: string, cwd: string) {
  const words = command.split(/\s+/);
  if (words.shift() !== 'git' || !words.every(word => PLAIN_WORD.test(word))) return null;
  let repo = cwd;
  if (words[0] === '-C') {
    repo = resolveStepDir(words[1] ?? '', cwd);
    words.splice(0, 2);
  }
  const verb = words.shift() ?? '';
  if (!repo || !['push', 'pull', 'fetch'].includes(verb)) return null;
  const targets = words.filter(word => !GIT_FLAGS.has(word) && !(verb !== 'push' && PRUNE_FLAGS.has(word)));
  const [remote = '', ...refs] = targets;
  // Force pushes, remote deletes, and options such as --receive-pack are only remembered word for word.
  if (remote.startsWith('-') || refs.some(ref => /^[-+]|:/.test(ref))) return null;
  return JSON.stringify(['git', verb, repo, remote]);
}

/** Safe developer CLI families (`gh pr/issue/run`, `<runner> test`, `<runner> run <script>`) scoped to `cwd`. */
function devCliKey(command: string, cwd: string): string | null {
  if (!cwd) return null;
  const words = command.split(/\s+/);
  if (!words.every(word => PLAIN_WORD.test(word))) return null;
  const bin = words.shift()?.split('/').pop() ?? '';
  if (bin === 'gh' && words.length >= 2) {
    const [group, action] = words;
    if (GH_SAFE_ACTIONS[group]?.has(action)) return JSON.stringify(['cli', 'gh', group, action, cwd]);
  }
  if (TEST_RUNNERS.has(bin) && words[0] === 'test' && !words.some(w => w === '-e' || w === '--eval')) {
    return JSON.stringify(['cli', bin, 'test', cwd]);
  }
  if (SCRIPT_RUNNERS.has(bin) && words[0] === 'run' && words.length === 2 && !words[1].startsWith('-')) {
    return JSON.stringify(['cli', bin, 'run', words[1], cwd]);
  }
  return null;
}

function singleCommandKey(segment: string, cwd: string): string {
  return gitKey(segment, cwd) ?? devCliKey(segment, cwd) ?? JSON.stringify(['exact', segment, cwd]);
}

/**
 * Keys for every command in a safe single or `&&`-chained invocation, or null when the command
 * contains dynamic shell constructs or unchainable destructive commands.
 */
export function commandGrantKeys(exit: SandboxExit | undefined): string[] | null {
  const raw = unwrapShell((exit?.command ?? '').trim()).replace(/\s+2>&1(?=\s*(?:$|&&))/g, '').trim();
  if (!raw || UNSAFE_GRANT.test(raw) || /\|\|/.test(raw)) return null;
  const parts = raw.split(/\s*&&\s*/);
  if (parts.some(part => !part)) return null;
  let cwd = normalizeAbsolutePath(exit?.cwd);
  const commands: Array<{ segment: string; cwd: string }> = [];
  for (const part of parts) {
    const cdMatch = /^cd\s+([\w@%+=:,./-]+)$/.exec(part);
    if (cdMatch) {
      const target = cdMatch[1];
      if (target === '-') return null;
      const nextDir = resolveStepDir(target, cwd);
      if (!nextDir) return null;
      cwd = nextDir;
      continue;
    }
    if (part === 'cd' || part.startsWith('cd ')) return null;
    commands.push({ segment: part, cwd });
  }
  if (!commands.length) return [JSON.stringify(['exact', raw, normalizeAbsolutePath(exit?.cwd)])];
  if (commands.length > 1) {
    for (const { segment } of commands) {
      const bin = segment.split(/\s+/)[0]?.split('/').pop() ?? '';
      if (!bin || UNCHAINABLE_BINS.has(bin)) return null;
    }
  }
  return [...new Set(commands.map(({ segment, cwd: dir }) => singleCommandKey(segment, dir)))];
}

/** Key shared by similar commands, or null when this command must be asked about every time. */
export function commandGrantKey(exit: SandboxExit | undefined): string | null {
  const keys = commandGrantKeys(exit);
  if (!keys?.length) return null;
  return keys.length === 1 ? keys[0] : JSON.stringify(['chain', ...keys]);
}
