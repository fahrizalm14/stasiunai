// Decides which shell commands count as "similar" when the user allows one outside the sandbox for a whole chat.
import { normalizeAbsolutePath } from './scoped-files.js';
import type { SandboxExit } from './types.js';

// Anything that chains, redirects, expands, or spans lines can hide a second command.
const COMPOUND = /[;&|<>`$(){}\\\n\r]/;
const PLAIN_WORD = /^[\w@%+=:,./~-]+$/;
const GIT_FLAGS = new Set(['-u', '--set-upstream', '-q', '--quiet', '-v', '--verbose', '--progress', '--ff-only', '--rebase', '--tags']);
// Harmless for a local copy, but `git push --prune` deletes remote branches.
const PRUNE_FLAGS = new Set(['-p', '--prune']);

/** Codex reports the command inside its own login shell call. */
function unwrapShell(command: string) {
  const match = command.match(/^(?:\/\S+\/)?(?:zsh|bash|sh) -l?c (?:'([^']*)'|"([^"\\$`]*)"|([\w./-]+))$/);
  return match ? (match[1] ?? match[2] ?? match[3] ?? '').trim() : command;
}

/** `git push|pull|fetch` in a known repo: the remote must match, the branch may differ. */
function gitKey(command: string, cwd: string) {
  const words = command.split(/\s+/);
  if (words.shift() !== 'git' || !words.every(word => PLAIN_WORD.test(word))) return null;
  let repo = cwd;
  if (words[0] === '-C') {
    repo = normalizeAbsolutePath(words[1]);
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

/** Key shared by similar commands, or null when this command must be asked about every time. */
export function commandGrantKey(exit: SandboxExit | undefined): string | null {
  let command = unwrapShell((exit?.command ?? '').trim()).replace(/\s+2>&1$/, '');
  let cwd = normalizeAbsolutePath(exit?.cwd);
  const moved = command.match(/^cd ([\w@%+=:,./-]+) && (.+)$/);
  if (moved?.[1].startsWith('/')) {
    cwd = normalizeAbsolutePath(moved[1]);
    command = moved[2].trim();
  }
  if (!command || COMPOUND.test(command)) return null;
  return gitKey(command, cwd) ?? JSON.stringify(['exact', command, cwd]);
}
