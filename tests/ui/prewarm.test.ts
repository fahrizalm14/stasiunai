import { expect, test } from 'bun:test';
import { createStore, type AgentId, type PermissionPreset } from '../../src/ui/state.js';
import { createAgentPrewarmer } from '../../src/ui/prewarm.js';
import type { HostPlatform } from '../../src/core/agents/common.js';
import { makePartialPlatform } from './editor-platform-fixture.js';

interface SetupOptions {
  agent?: AgentId;
  permission?: PermissionPreset;
  persisted?: boolean;
  remote?: boolean;
  platformMode?: 'bridge' | 'desktop' | 'fake';
  sessions?: HostPlatform['sessions'];
}

function setup({
  agent = 'agy', permission = 'read-only', persisted = false, remote = false, platformMode = 'desktop', sessions = undefined,
}: SetupOptions = {}) {
  const store = createStore();
  store.state.platformMode = platformMode;
  store.state.accessState = 'granted';
  store.state.modelsByAgent.agy = [{ id: 'gemini-4-neon-medium', label: 'Gemini 4 Neon', efforts: ['medium'], variants: { medium: 'gemini-4-neon-medium' } }];
  const conv = store.getActiveConversation();
  conv.activeAgent = agent;
  conv.activePermission = permission;
  conv.activeModel = 'gemini-4-neon-medium';
  conv.activeEffort = 'medium';
  conv.persisted = persisted;
  conv.remote = remote;
  conv.cwd = '/proj';
  const calls: Array<{ agent: AgentId; opts: Record<string, unknown> }> = [];
  const basePlatform = makePartialPlatform({
    kind: platformMode,
    fs: { ...makePartialPlatform().fs, home: async () => '/home/u' },
    proc: { ...makePartialPlatform().proc, spawn: () => { throw new Error('unexpected spawn'); } },
  });
  const platform: HostPlatform = sessions ? { ...basePlatform, sessions } : basePlatform;
  const prewarmer = createAgentPrewarmer({
    store,
    getPlatform: () => platform,
    outputFolder: async (_p, id) => `/home/u/.stasiunai/artifacts/${id}/output`,
    prewarm: async (_p, a, opts) => { calls.push({ agent: a, opts: opts as unknown as Record<string, unknown> }); return true; },
    delayMs: 15,
  });
  return { store, conv, calls, prewarmer };
}

test('prewarms remote agy stream-json turns and debounces rapid state updates', async () => {
  const { prewarmer, calls } = setup({ permission: 'edit', remote: true });
  prewarmer.schedule();
  prewarmer.schedule();
  await Bun.sleep(30);
  expect(calls).toHaveLength(1);
  expect(calls[0]).toEqual({
    agent: 'agy',
    opts: expect.objectContaining({ cwd: '/proj', model: 'gemini-4-neon-medium', effort: 'medium', permission: 'edit', remote: true }),
  });
  expect(calls[0].opts.artifactOutput).toBeUndefined();
});

test('skips local agy (ACP), ask preset, non-agy agents, and bridge sessions', async () => {
  const configs: SetupOptions[] = [
    { permission: 'read-only', persisted: false, remote: false },
    { permission: 'edit', persisted: true, remote: false },
    { permission: 'ask', persisted: true, remote: true },
    { agent: 'claude', permission: 'read-only', persisted: true, remote: true },
    { permission: 'edit', persisted: true, remote: true, sessions: {} as NonNullable<HostPlatform['sessions']> },
  ];
  for (const cfg of configs) {
    const { prewarmer, calls } = setup(cfg);
    prewarmer.schedule();
    await Bun.sleep(25);
    expect(calls).toHaveLength(0);
  }
});
