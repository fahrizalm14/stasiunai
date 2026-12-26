import { expect, test } from 'bun:test';
import * as agy from '../../src/core/agents/agy.js';
import * as claude from '../../src/core/agents/claude.js';
import * as codex from '../../src/core/agents/codex.js';
import type { AgentOptions } from '../../src/core/agents/common.js';
import { mapEffort, parseAgyModels, parseClaudeModels, parseCodexModels } from '../../src/core/agents/models.js';
import type { StreamState } from '../../src/core/agents/stream-state.js';
import type { AgentId } from '../../src/core/types.js';
import { createFakePlatform } from '../../src/platform/fake.js';
import { must } from '../platform/mock.js';

const prompt = '-Use cat notes.txt; $(pwd) literally';
const base = { cwd: '/tmp/stasiun cwd', prompt, sessionId: 'previous-session' };
const readSettingsArg = (args: string[]) =>
  JSON.parse(must(args.find(arg => arg.startsWith('--settings=')), '--settings arg').slice('--settings='.length));

test('Claude reads the prompt from stdin as stream-json and configures resume, model and effort', () => {
  const args = claude.buildArgs({ ...base, model: 'haiku', effort: 'max' });
  expect(args).toEqual([
    '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
    '--include-partial-messages', '--replay-user-messages',
    '--strict-mcp-config', '--disable-slash-commands',
    '--setting-sources', 'project', '--permission-mode', 'bypassPermissions',
    '--disallowedTools', 'Artifact,Skill', '--settings={"disableArtifact":true,"autoCompactWindow":120000,"permissions":{}}', '--resume', base.sessionId,
    '--model', 'haiku', '--effort', 'max',
  ]);
  expect(args).not.toContain(prompt);
  const line = claude.userLine(prompt);
  expect(line.endsWith('\n')).toBe(true);
  expect(JSON.parse(line)).toEqual({ type: 'user', message: { role: 'user', content: prompt }, parent_tool_use_id: null });
});

test('Codex resume puts the ID first and uses its own sandbox option', () => {
  expect(codex.buildArgs({ ...base, model: 'gpt-6.2-sol', effort: 'max' })).toEqual([
    'exec', 'resume', base.sessionId, '--json', '--skip-git-repo-check', '-c', 'sandbox_mode="danger-full-access"',
    '--ignore-user-config', '-c', 'mcp_servers={}', '-c', 'approval_policy="never"',
    '-c', 'model_auto_compact_token_limit=100000', '-m', 'gpt-6.2-sol',
    '-c', 'model_reasoning_effort=xhigh', '--', prompt,
  ]);
});

test('turn network grants preserve existing sandbox and command permissions', () => {
  const flag = 'sandbox_workspace_write.network_access=true';
  for (const sessionId of [undefined, base.sessionId]) {
    const opts: AgentOptions = { ...base, sessionId, protectWrites: true, permission: 'edit', networkAccess: true };
    const args = codex.buildArgs(opts);
    expect(args).toContain(sessionId ? 'sandbox_mode="workspace-write"' : 'workspace-write');
    expect(args).toContain(flag);
    const plan = codex.buildArgs({ ...opts, permission: 'read-only' });
    expect(plan).toContain(sessionId ? 'sandbox_mode="read-only"' : 'read-only');
    expect(plan).toContain('web_search="live"');
    expect(plan).not.toContain(flag);
    expect(codex.buildArgs({ ...opts, networkAccess: false })).not.toContain(flag);
    expect(codex.buildArgs({ ...opts, remote: true })).not.toContain(flag);
  }
  const opts: AgentOptions = { ...base, permission: 'edit' };
  const grant = agy.buildArgs({ ...opts, networkAccess: true });
  expect(grant).toContain('--sandbox');
  expect(readSettingsArg(grant).permissions.allow).toEqual([
    ...readSettingsArg(agy.buildArgs(opts)).permissions.allow, 'read_url(*)',
  ]);
  expect(readSettingsArg(agy.buildArgs({ ...opts, networkAccess: true, remote: true })).permissions.allow).not.toContain('read_url(*)');
  const agyPlan: AgentOptions = { ...opts, permission: 'read-only' };
  expect(readSettingsArg(agy.buildArgs({ ...agyPlan, networkAccess: true })).permissions).toEqual({
    ...readSettingsArg(agy.buildArgs(agyPlan)).permissions,
    allow: [...readSettingsArg(agy.buildArgs(agyPlan)).permissions.allow, 'read_url(*)'],
  });
  const claudePlan = claude.buildArgs({ ...opts, permission: 'read-only', protectWrites: true, networkAccess: true });
  expect(claudePlan).toContain('default');
  expect(claudePlan).toContain('Read,Glob,Grep,WebFetch,WebSearch');
  expect(readSettingsArg(claudePlan).permissions).toEqual({
    blockWritesOutsideWorkingDirectories: true, allow: ['WebFetch', 'WebSearch'],
  });
  expect(claude.buildArgs({ ...opts, networkAccess: true, minimal: true }))
    .toEqual(claude.buildArgs({ ...opts, minimal: true }));
});

test('every prompt is separated from flags and subcommands', () => {
  for (const text of ['hello', 'resume', 'review', '--help', '-', '- list item']) {
    const opts = { cwd: base.cwd, prompt: text };
    expect(codex.buildArgs(opts).slice(-2)).toEqual(['--', text]);
    expect(claude.buildArgs(opts)).not.toContain(text);
    expect(agy.buildArgs(opts)).not.toContain(`-p=${text}`);
    expect(agy.buildArgs({ ...opts, minimal: true })[0]).toBe(`-p=${text}`);
  }
});

test('Antigravity arguments map model variant and include remote project only in remote mode', () => {
  const opts = { ...base, model: 'gemini-4-neon-low', effort: 'max', project: 'my-project' };
  expect(agy.buildArgs({ ...opts, remote: true })).toEqual([
    '--input-format', 'stream-json', '--output-format', 'stream-json', '--disable-slash-commands', `--add-dir=${base.cwd}`, '--mode', 'accept-edits',
    `--settings=${JSON.stringify({ permissions: { allow: ['command(*)', 'command(**)'], deny: ['mcp(*)'] } })}`,
    `--conversation=${base.sessionId}`, '--model=gemini-4-neon-xhigh', '--remote-agent', '--project=my-project',
  ]);
  const line = agy.userLine(prompt);
  expect(line.endsWith('\n')).toBe(true);
  expect(JSON.parse(line)).toEqual({ event: 'user', message: { role: 'user', content: prompt } });
  expect(agy.buildArgs(opts)).not.toContain('--project=my-project');
  const direct = agy.buildArgs({ ...opts, model: 'unsuffixed-model' });
  expect(direct).toContain('--model=unsuffixed-model');
  expect(direct).toContain('--effort=xhigh');
  expect(agy.buildArgs({ ...opts, project: '--help', remote: true })).toContain('--project=--help');
});

test('permission presets for all adapters', () => {
  const matrix: Array<[NonNullable<AgentOptions['permission']>, string, string, string]> = [
    ['read-only', 'default', 'read-only', '--sandbox'],
    // Tanya asks per action in Claude Code; Codex exec has no approval channel, so it stays in the folder.
    ['ask', 'default', 'workspace-write', 'accept-edits'],
    // Auto has no permission prompts for Claude Code and no sandbox for Codex.
    ['workspace-write', 'bypassPermissions', 'danger-full-access', 'accept-edits'],
    // The retired "full" preset runs as Auto for every adapter.
    ['full', 'bypassPermissions', 'danger-full-access', 'accept-edits'],
  ];
  for (const [permission, claudeMode, codexMode, agyMode] of matrix) {
    const opts = { ...base, permission };
    expect(claude.buildArgs(opts)).toContain(claudeMode);
    expect(codex.buildArgs({ ...opts, sessionId: undefined })).toContain(codexMode);
    expect(codex.buildArgs(opts)).toContain(`sandbox_mode="${codexMode}"`);
    expect(agy.buildArgs(opts)).toContain(agyMode);
  }
  for (const adapter of [claude, codex, agy]) {
    expect(() => adapter.buildArgs({ ...base, permission: 'typo' as AgentOptions['permission'] })).toThrow();
  }
});

test('all common reasoning values map to the supported CLI spellings', () => {
  for (const agent of ['claude', 'codex', 'agy'] as AgentId[]) {
    expect(['low', 'medium', 'high', 'max'].map(effort => mapEffort(agent, effort)))
      .toEqual(['low', 'medium', 'high', agent === 'claude' ? 'max' : 'xhigh']);
  }
});

test('model parsers expose only listed effort levels', () => {
  expect(parseCodexModels(JSON.stringify({
    models: [{ slug: 'gpt-6.2-sol', display_name: 'GPT-6.2 Sol',
      supported_reasoning_levels: [{ effort: 'low' }, { effort: 'xhigh' }, { effort: 'minimal' }] }, null],
  }))).toEqual([{ id: 'gpt-6.2-sol', label: 'GPT-6.2 Sol', efforts: ['low', 'max'] }]);
  expect(parseAgyModels(`
Available models:
┌───────────────────────┬─────────────────────────┐
│ ID                    │ Name                    │
│ gemini-4-neon-high    │ Gemini 4 Neon (High)   │
│ gemini-4-neon-low     │ Gemini 4 Neon (Low)    │
│ gemini-4-neon-xhigh   │ Gemini 4 Neon (XHigh)  │
└───────────────────────┴─────────────────────────┘
gemini-4-flash - Gemini 4 Flash
\x1b[32mclaude-opus-medium\x1b[0m  Claude Opus
`)).toEqual([
    { id: 'gemini-4-neon-low', label: 'Gemini 4 Neon', efforts: ['low', 'high', 'max'],
      variants: { low: 'gemini-4-neon-low', high: 'gemini-4-neon-high', max: 'gemini-4-neon-xhigh' } },
    { id: 'gemini-4-flash', label: 'Gemini 4 Flash', efforts: [] },
    { id: 'claude-opus-medium', label: 'Claude Opus', efforts: ['medium'],
      variants: { medium: 'claude-opus-medium' } },
  ]);
});

test('Antigravity maps effort to the exact catalog IDs and keeps explicit -max', () => {
  const [model] = parseAgyModels('example-model-low  Example (Low)\nexample-model-max  Example (Max)');
  const opts = { ...base, model: 'example-model', modelVariants: model.variants, effort: 'max' };
  expect(agy.buildArgs(opts)).toContain('--model=example-model-max');
  expect(agy.buildArgs({ ...opts, modelVariants: undefined, model: 'example-model-max' }))
    .toContain('--model=example-model-max');
  expect(agy.buildArgs({ ...opts, modelVariants: { max: 'example-model-xhigh' }, model: 'example-model-max' }))
    .toContain('--model=example-model-max');
  expect(agy.buildArgs({ ...opts, model: model.id, effort: 'high' })).toContain('--model=example-model-low');
});

test('model catalogs requiring a platform reject missing platforms with EINVAL', async () => {
  await expect(codex.listModels()).rejects.toMatchObject({ code: 'EINVAL' });
  await expect(agy.listModels()).rejects.toMatchObject({ code: 'EINVAL' });
});

const claudeCatalog = [
  { value: 'default', displayName: 'Default', supportsEffort: true, supportedEffortLevels: ['low'] },
  { value: 'sonnet', resolvedModel: 'claude-sonnet-x', displayName: 'Sonnet X', supportsEffort: true,
    supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'] },
  { value: 'claude-next', resolvedModel: 'claude-next-1', supportedEffortLevels: ['low'] },
  { value: 'claude-old', displayName: 'Old', overflow: true },
  null,
];

test('Claude model parser hides default and overflow entries and maps effort levels', () => {
  expect(parseClaudeModels(claudeCatalog)).toEqual([
    { id: 'sonnet', label: 'Sonnet X', efforts: ['low', 'medium', 'high', 'max'] },
    { id: 'claude-next', label: 'claude-next-1', efforts: [] },
  ]);
  expect(parseClaudeModels(undefined)).toEqual([]);
});

function claudeProbePlatform(reply?: (output: (chunk: string) => void, exit: (code: number | null, signal: string | null) => void) => void) {
  const platform = createFakePlatform();
  const calls: Array<{ cmd: string; args: string[]; input: string; killed: boolean }> = [];
  platform.proc.spawn = (cmd, args) => {
    const call = { cmd, args, input: '', killed: false };
    let output: (chunk: string) => void = () => {};
    let exit: (code: number | null, signal: string | null) => void = () => {};
    calls.push(call);
    return {
      pid: Promise.resolve(1),
      onOutput(event, listener) { if (event === 'stdout') output = listener; },
      onExit(listener) { exit = listener; },
      onError() {},
      async write(data) { call.input += data; queueMicrotask(() => reply?.(output, exit)); },
      async end() {},
      async kill() { call.killed = true; },
    };
  };
  return { platform, calls };
}

const controlResponse = (models: unknown[]) => JSON.stringify({ type: 'control_response',
  response: { subtype: 'success', request_id: 'probe-models', response: { models, account: { email: 'x@example.com' } } } }) + '\n';

test('Claude model list probes the CLI once, stops it and caches the result', async () => {
  const line = controlResponse(claudeCatalog);
  const { platform, calls } = claudeProbePlatform(output => {
    output('{"type":"system"}\n' + line.slice(0, 40));
    output(line.slice(40));
  });
  const models = await claude.listModels(platform);
  expect(models.map(model => model.id)).toEqual(['sonnet', 'claude-next']);
  expect(JSON.stringify(models)).not.toContain('example.com');
  expect(await claude.listModels(platform)).toEqual(models);
  expect(calls).toHaveLength(1);
  expect(calls[0]?.cmd).toBe('/home/stasiunai/.local/bin/claude');
  expect(calls[0]?.args).toContain('--no-session-persistence');
  expect(JSON.parse(must(calls[0]?.input, 'probe input')).request).toEqual({ subtype: 'initialize' });
  expect(calls[0]?.killed).toBe(true);
  await claude.listModels(platform, { refresh: true });
  expect(calls).toHaveLength(2);
});

test('Claude model list falls back to aliases on failure without caching them', async () => {
  const replies: Record<string, Parameters<typeof claudeProbePlatform>[0]> = {
    empty: output => output(controlResponse([])),
    exit: (_output, exit) => exit(1, null),
    timeout: undefined,
  };
  for (const reply of Object.values(replies)) {
    const { platform, calls } = claudeProbePlatform(reply);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const models = await claude.listModels(platform, { timeout: 20 });
      expect(models.map(model => model.id)).toEqual(['fable', 'opus', 'sonnet', 'haiku']);
    }
    expect(calls).toHaveLength(2);
    expect(calls.every(call => call.killed)).toBe(true);
  }
});

test('Antigravity quota fractions require an indicator and reject dates', async () => {
  const platform = createFakePlatform();
  platform.proc.run = async () => ({ code: 0, stderr: '', signal: null, truncated: false, stdout: [
    'Reset 12/15/2026', 'Date remaining 12 / 15 / 2026', 'Status 1/4',
    'Usage 2/10 used', 'Gemini 3 / 4 remaining', 'Gemini 50% remaining',
  ].join('\n') });
  const events = await agy.listUsage(platform);
  expect(events.map(event => event.utilization)).toEqual([0.2, 0.25, 0.5]);
  expect(events.every(event => event.status === 'allowed')).toBe(true);
});

test('model list calls use platform and cache until explicitly refreshed', async () => {
  const fake = createFakePlatform({ delay: 0 });
  expect((await claude.listModels()).map(model => model.id)).toEqual(['fable', 'opus', 'sonnet', 'haiku']);
  const original = await codex.listModels(fake);
  expect(original[0]?.id).toBe('gpt-6.2-sol');
  await fake.fs.writeText('~/.codex/models_cache.json', '{"models":[{"slug":"new"}]}');
  expect(await codex.listModels(fake)).toEqual(original);
  expect((await codex.listModels(fake, { refresh: true }))[0]?.id).toBe('new');
  expect((await agy.listModels(fake))[0]?.efforts).toEqual(['low', 'high']);
  const [usage] = await agy.listUsage(fake);
  expect(usage).toMatchObject({ type: 'limit', agent: 'agy', resetsAt: null });
  expect(usage?.utilization).toBeCloseTo(0.2);
});

test('agy presets never use plan mode and grant commands via settings', () => {
  const read = agy.buildArgs({ ...base, permission: 'read-only' });
  expect(read).not.toContain('plan');
  expect(read).not.toContain('accept-edits');
  const readSettings = readSettingsArg(read);
  expect(readSettings.agentMode).toBe('');
  expect(readSettings.permissions.allow).toEqual([]);
  expect(readSettings.permissions.deny).toContain('command(*)');
  expect(readSettings.permissions.deny).toContain('write_file(*)');
  const edit = agy.buildArgs({ ...base, permission: 'workspace-write' });
  const editRules = readSettingsArg(edit).permissions.allow;
  expect(edit).toContain('accept-edits');
  // Auto runs every command, so Bash is not limited to a read/dev allow-list.
  expect(editRules).toEqual(['command(*)', 'command(**)']);
  const legacyFull = agy.buildArgs({ ...base, permission: 'full' });
  expect(legacyFull).toContain('accept-edits');
  expect(legacyFull).not.toContain('--dangerously-skip-permissions');
});

test('Tanya asks through the stdio prompt tool only when the host can answer', () => {
  const ask: AgentOptions = { ...base, permission: 'ask' };
  expect(claude.buildArgs({ ...ask, onApproval: () => {} })).toContain('--permission-prompt-tool');
  expect(claude.buildArgs({ ...ask, onApproval: () => {} })).toContain('stdio');
  expect(claude.buildArgs({ ...ask })).not.toContain('--permission-prompt-tool');
});

test('Auto keeps the prompt channel for the CLI safety guard; Plan and internal turns do not', () => {
  const host = { ...base, onApproval: () => {} };
  expect(claude.buildArgs(host)).toContain('--permission-prompt-tool');
  expect(claude.buildArgs(host)).toContain('bypassPermissions');
  expect(claude.buildArgs(host).join(' ')).toContain('Artifact,Skill,AskUserQuestion,EnterPlanMode,ExitPlanMode');
  expect(claude.buildArgs(base)).not.toContain('--permission-prompt-tool');
  expect(claude.buildArgs({ ...host, permission: 'read-only' })).not.toContain('--permission-prompt-tool');
  expect(claude.buildArgs({ ...host, minimal: true })).not.toContain('--permission-prompt-tool');
});

test('worktree protection blocks writes outside the working directory where supported', () => {
  const claudeArgs = claude.buildArgs({ ...base, protectWrites: true });
  expect(claudeArgs).toContain('bypassPermissions');
  expect(claudeArgs).not.toContain('acceptEdits');
  const settings = readSettingsArg(claudeArgs);
  expect(settings.permissions.blockWritesOutsideWorkingDirectories).toBe(true);
  const normal = readSettingsArg(claude.buildArgs(base));
  expect(normal.permissions.blockWritesOutsideWorkingDirectories).toBeUndefined();
  expect(normal.disableArtifact).toBe(true);

  const codexResume = codex.buildArgs({ ...base, protectWrites: true });
  expect(codexResume).toContain('sandbox_mode="workspace-write"');
  const codexNew = codex.buildArgs({ ...base, sessionId: undefined, protectWrites: true });
  expect(codexNew).toContain('workspace-write');
  expect(codex.buildArgs({ ...base, sessionId: undefined })).toContain('danger-full-access');

  const agyArgs = agy.buildArgs({ ...base, protectWrites: true });
  expect(agyArgs).toContain(`--add-dir=${base.cwd}`);
});

test('long sessions compact early, while one-shot tasks and side chats keep the CLI default', () => {
  const window = (opts: AgentOptions) => readSettingsArg(claude.buildArgs(opts)).autoCompactWindow;
  const limit = 'model_auto_compact_token_limit=100000';
  const agyLimit = 'AGY_CLI_AUTO_COMPACT_OVERRIDE=100000';
  expect(agy.launchCommand('/bin/agy', ['acp'], base)).toEqual(['/usr/bin/env', [agyLimit, '/bin/agy', 'acp']]);
  for (const permission of ['read-only', 'ask', 'edit'] as const) {
    expect(window({ ...base, permission })).toBe(120_000);
    expect(codex.buildArgs({ ...base, permission })).toContain(limit);
    expect(codex.buildArgs({ ...base, sessionId: undefined, permission })).toContain(limit);
  }
  for (const extra of [{ minimal: true }, { sideChat: true }]) {
    expect(window({ ...base, ...extra })).toBeUndefined();
    expect(codex.buildArgs({ ...base, ...extra })).not.toContain(limit);
    expect(agy.launchCommand('/bin/agy', ['acp'], { ...base, ...extra })).toEqual(['/bin/agy', ['acp']]);
  }
});

test('minimal mode disables tools and session persistence across adapters', () => {
  const claudeArgs = claude.buildArgs({ cwd: base.cwd, prompt: 'ringkas', permission: 'read-only', minimal: true });
  expect(claudeArgs).toContain('--strict-mcp-config');
  expect(claudeArgs).toContain('--disable-slash-commands');
  expect(claudeArgs).toContain('--no-session-persistence');
  expect(claudeArgs.slice(claudeArgs.indexOf('--tools'), claudeArgs.indexOf('--tools') + 2)).toEqual(['--tools', '']);

  const codexArgs = codex.buildArgs({ cwd: base.cwd, prompt: 'ringkas', permission: 'read-only', minimal: true });
  expect(codexArgs).toContain('--ignore-user-config');
  expect(codexArgs).toContain('mcp_servers={}');
  expect(codexArgs).toContain('--ephemeral');

  const agyArgs = agy.buildArgs({ cwd: base.cwd, prompt: 'ringkas', permission: 'read-only', minimal: true });
  expect(agyArgs).toContain('--disable-slash-commands');
  const agySettings = readSettingsArg(agyArgs);
  expect(agySettings.permissions.allow).toEqual([]);
  expect(agySettings.permissions.deny).toContain('write_to_file');

  const claudeRead = claude.buildArgs({ cwd: base.cwd, prompt: 'baca', permission: 'read-only' });
  expect(claudeRead).toContain('--disallowedTools');
  expect(claudeRead).toContain('Artifact,Skill,mcp__*');
  expect(claudeRead).toContain('Read,Glob,Grep');
  expect(claudeRead).not.toContain('plan');
});

test('Claude approval requests read the CLI input field and reach the host', () => {
  const answers: Array<[string, boolean]> = [];
  const state: StreamState = { interactive: true, respondControl: (id, allow) => { answers.push([id, allow]); return true; } };
  const events = claude.parseLine(JSON.stringify({
    type: 'control_request', request_id: 'r1',
    request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'gh --version' } },
  }), state);
  expect(events).toEqual([expect.objectContaining({ type: 'approval', id: 'r1', tool: 'Bash', detail: 'gh --version' })]);
  expect(answers).toEqual([]);
});
