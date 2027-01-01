import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildArgs } from '../../src/core/agents/claude.js';
import { sharedGitDirs } from '../../src/core/agents/claude-sandbox.js';
import type { AgentOptions } from '../../src/core/agents/common.js';
import { createNodePlatform } from '../../src/platform/node.js';

const base: AgentOptions = { prompt: 'x', cwd: '/w/web', additionalDirs: ['/w/api'], protectWrites: true, permission: 'edit' };
const settings = (opts: AgentOptions, gitDirs?: string[]) => {
  const arg = buildArgs(opts, gitDirs).find(item => item.startsWith('--settings='));
  return JSON.parse(arg?.slice('--settings='.length) ?? '{}');
};

test('write-limited Auto and Tanya run shell commands in a sandbox that fails closed', () => {
  for (const permission of ['edit', 'ask'] as const) for (const additionalDirs of [['/w/api'], undefined]) {
    const { sandbox, permissions } = settings({ ...base, permission, additionalDirs });
    expect(permissions.blockWritesOutsideWorkingDirectories).toBe(true);
    expect(sandbox).toMatchObject({
      enabled: true, failIfUnavailable: true, allowUnsandboxedCommands: false, autoAllowBashIfSandboxed: false,
    });
    expect(sandbox.filesystem).toBeUndefined();
  }
});

test('unrestricted, Plan, and internal turns keep their settings', () => {
  for (const opts of [
    { ...base, protectWrites: false }, { ...base, permission: 'read' as const }, { ...base, minimal: true },
  ]) expect(settings(opts).sandbox).toBeUndefined();
});

test('a shared Git folder is writable except its hooks and config', () => {
  expect(settings(base, ['/repo/api/.git']).sandbox.filesystem).toEqual({
    allowWrite: ['/repo/api/.git'], denyWrite: ['/repo/api/.git/hooks', '/repo/api/.git/config'],
  });
});

let root = '';
beforeAll(async () => { root = await realpath(await mkdtemp(join(tmpdir(), 'stasiun-sandbox-'))); });
afterAll(async () => { await rm(root, { recursive: true, force: true }); });

test('only linked worktrees report a shared Git folder', async () => {
  const git = (...args: string[]) => {
    const result = Bun.spawnSync(['git', '-c', 'user.name=Uji', '-c', 'user.email=uji@example.invalid', ...args], { cwd: root });
    expect(result.exitCode).toBe(0);
  };
  git('init', '-q', 'api');
  git('-C', 'api', 'commit', '-q', '--allow-empty', '-m', 'awal');
  git('-C', 'api', 'worktree', 'add', '-q', '--detach', join(root, 'wt'));
  const dirs = [join(root, 'wt'), join(root, 'api'), root, join(root, 'hilang')];
  expect(await sharedGitDirs(createNodePlatform(), dirs)).toEqual([join(root, 'api/.git')]);
});
