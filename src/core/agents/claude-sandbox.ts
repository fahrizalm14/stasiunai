import { runGit } from '../git.js';
import type { HostPlatform } from '../../platform/sessions.js';
import { claudeAsks, permissionPreset, type AgentOptions } from './common.js';

/**
 * `blockWritesOutsideWorkingDirectories` covers only the file tools, so a write-limited chat (worktree,
 * several folders, no project) also runs shell commands in the OS sandbox. Plan has no shell tool.
 */
export function needsShellSandbox(opts: AgentOptions) {
  return Boolean(opts.protectWrites && !opts.minimal && permissionPreset(opts.permission) !== 'read');
}

/**
 * Auto inside the sandbox with a user to ask. `bypassPermissions` would leave the sandbox without a prompt, so
 * this turn runs in the default mode and the app allows everything the sandbox does not decide.
 */
export function asksToLeaveSandbox(opts: AgentOptions) {
  return needsShellSandbox(opts) && claudeAsks(opts) && permissionPreset(opts.permission) === 'edit';
}

/**
 * Git folders that linked worktrees share with their origin checkout. Claude Code opens the one of `cwd`
 * itself; a worktree added with `--add-dir` cannot commit without this.
 */
export async function sharedGitDirs(platform: HostPlatform, dirs: readonly string[]) {
  const found = await Promise.all(dirs.map(async dir => {
    const result = await runGit(platform, dir, ['rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir'])
      .catch(() => null);
    if (!result || result.code !== 0) return '';
    const [own, shared] = result.stdout.trim().split('\n');
    return shared?.startsWith('/') && own !== shared ? shared : '';
  }));
  return [...new Set(found.filter(Boolean))];
}

/**
 * Never starts without a sandbox. A blocked command may run again outside it only through a prompt, so a turn
 * without a user to ask has no such retry. Auto runs sandboxed commands without prompts. `gh` needs the system
 * TLS service and dev servers need local ports. Package caches move to the sandbox temp folder because the ones
 * in home are outside the chosen folders.
 */
export function shellSandbox(opts: AgentOptions, gitDirs: readonly string[]) {
  return {
    env: { npm_config_cache: '/tmp/claude/npm-cache', BUN_INSTALL_CACHE_DIR: '/tmp/claude/bun-cache' },
    sandbox: {
      enabled: true, failIfUnavailable: true,
      allowUnsandboxedCommands: claudeAsks(opts), autoAllowBashIfSandboxed: asksToLeaveSandbox(opts),
      enableWeakerNetworkIsolation: true, network: { allowLocalBinding: true },
      ...(gitDirs.length ? { filesystem: {
        allowWrite: [...gitDirs],
        // Hooks and config of the origin checkout run code outside the sandbox later.
        denyWrite: gitDirs.flatMap(dir => [`${dir}/hooks`, `${dir}/config`]),
      } } : {}),
    },
  };
}
