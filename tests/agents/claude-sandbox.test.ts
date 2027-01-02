import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bindClaudeControl } from '../../src/core/agents/claude-control.js';
import { buildArgs, parseLine } from '../../src/core/agents/claude.js';
import type { StreamState } from '../../src/core/agents/stream-state.js';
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

test('with a user to ask, a blocked command may leave the sandbox only through a prompt', () => {
  const onApproval = () => {};
  const mode = (opts: AgentOptions) => { const args = buildArgs(opts); return args[args.indexOf('--permission-mode') + 1]; };
  expect(settings({ ...base, onApproval }).sandbox).toMatchObject({ allowUnsandboxedCommands: true, autoAllowBashIfSandboxed: true });
  expect(settings({ ...base, onApproval, permission: 'ask' }).sandbox)
    .toMatchObject({ allowUnsandboxedCommands: true, autoAllowBashIfSandboxed: false });
  // bypassPermissions would leave the sandbox without asking.
  expect(mode({ ...base, onApproval })).toBe('default');
  expect(mode({ ...base, onApproval, protectWrites: false })).toBe('bypassPermissions');
});

test('sandboxed Auto answers in-scope prompts itself and only asks on safety checks or outside targets', async () => {
  const sent: string[] = [];
  const state: StreamState = {};
  expect(settings({ ...base, onApproval: () => {} }).permissions.allow).toEqual(['WebFetch', 'WebSearch']);
  bindClaudeControl(state, { ...base, onApproval: () => {} }, async data => { sent.push(data); }, () => false);
  const ask = (id: string, tool_name: string, input: object, extra = {}) => parseLine(JSON.stringify({
    type: 'control_request', request_id: id, request: { subtype: 'can_use_tool', tool_name, input, ...extra },
  }), state);
  expect(ask('1', 'Edit', { file_path: '/w/web/a.ts' })).toEqual([]);
  expect(ask('2', 'mcp__x__y', {})).toEqual([]);
  expect(ask('3', 'Read', { file_path: '/etc/hosts' }, { blocked_path: '/etc/hosts' })).toEqual([]);
  expect(ask('4', 'Bash', { command: 'git push', dangerouslyDisableSandbox: true })).toEqual([]);
  expect(ask('5', 'Bash', { command: 'rm -rf x' })).toEqual([]);
  await Promise.resolve();
  expect(sent.map(line => JSON.parse(line).response.response.behavior)).toEqual(['allow', 'allow', 'allow', 'allow', 'allow']);
  expect(ask('6', 'Edit', { file_path: '/w/web/.git/config' }, { decision_reason_type: 'safetyCheck' })).toHaveLength(1);
  expect(ask('7', 'Write', { file_path: '/lain/a' }, { blocked_path: '/lain/a' })).toHaveLength(1);
  expect(ask('8', 'Bash', { command: 'cd /lain && git push', dangerouslyDisableSandbox: true }))
    .toMatchObject([{ type: 'approval', detail: 'cd /lain && git push', sandboxExit: { command: 'cd /lain && git push' } }]);
  await Promise.resolve();
  expect(sent).toHaveLength(5);

  const askState: StreamState = {};
  bindClaudeControl(askState, { ...base, permission: 'ask', onApproval: () => {} }, async () => {}, () => false);
  expect(parseLine(JSON.stringify({
    type: 'control_request', request_id: '9',
    request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'git push', dangerouslyDisableSandbox: true } },
  }), askState)).toMatchObject([{ type: 'approval', detail: 'git push', sandboxExit: { command: 'git push' } }]);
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
