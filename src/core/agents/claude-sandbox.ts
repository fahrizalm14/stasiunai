import { runGit } from '../git.js';
import type { HostPlatform } from '../../platform/sessions.js';
import { permissionPreset, type AgentOptions } from './common.js';

/**
 * `blockWritesOutsideWorkingDirectories` covers only the file tools, so a write-limited chat (worktree,
 * several folders, no project) also runs shell commands in the OS sandbox. Plan has no shell tool.
 */
export function needsShellSandbox(opts: AgentOptions) {
  return Boolean(opts.protectWrites && !opts.minimal && permissionPreset(opts.permission) !== 'read');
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
 * Fails closed: no unsandboxed retry and no start without a sandbox. Approval prompts stay as the preset
 * decides. `gh` needs the system TLS service and dev servers need local ports. Package caches move to the
 * sandbox temp folder because the ones in home are outside the chosen folders.
 */
export function shellSandbox(gitDirs: readonly string[]) {
  return {
    env: { npm_config_cache: '/tmp/claude/npm-cache', BUN_INSTALL_CACHE_DIR: '/tmp/claude/bun-cache' },
    sandbox: {
      enabled: true, failIfUnavailable: true, allowUnsandboxedCommands: false, autoAllowBashIfSandboxed: false,
      enableWeakerNetworkIsolation: true, network: { allowLocalBinding: true },
      ...(gitDirs.length ? { filesystem: {
        allowWrite: [...gitDirs],
        // Hooks and config of the origin checkout run code outside the sandbox later.
        denyWrite: gitDirs.flatMap(dir => [`${dir}/hooks`, `${dir}/config`]),
      } } : {}),
    },
  };
}
