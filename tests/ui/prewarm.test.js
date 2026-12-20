import { expect, test } from 'bun:test';
import { createStore } from '../../src/ui/state.js';
import { createAgentPrewarmer } from '../../src/ui/prewarm.js';

function setup({ agent = 'agy', permission = 'read-only', persisted = false, platformMode = 'desktop', sessions = undefined } = {}) {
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
  conv.cwd = '/proj';
  const calls = [];
  const platform = { kind: platformMode, ...(sessions ? { sessions } : {}), fs: { home: async () => '/home/u' }, proc: { spawn() {} } };
  const prewarmer = createAgentPrewarmer({
    store,
    getPlatform: () => platform,
    outputFolder: async (_p, id) => `/home/u/.stasiunai/artifacts/${id}/output`,
    prewarm: async (_p, a, opts) => { calls.push({ agent: a, opts }); return true; },
    delayMs: 15,
  });
  return { store, conv, calls, prewarmer };
}

test('prewarms agy for a Plan draft and debounces rapid state updates', async () => {
  const { prewarmer, calls } = setup({ permission: 'read-only', persisted: false });
  prewarmer.schedule();
  prewarmer.schedule();
  await Bun.sleep(30);
  expect(calls).toHaveLength(1);
  expect(calls[0]).toEqual({
    agent: 'agy',
    opts: expect.objectContaining({ cwd: '/proj', model: 'gemini-4-neon-medium', effort: 'medium', permission: 'read-only' }),
  });
  expect(calls[0].opts.artifactOutput).toBeUndefined();
});

test('skips unpersisted Auto draft, ask preset, non-agy agents, and bridge sessions; prewarms persisted Auto chat with artifactOutput', async () => {
  for (const cfg of [
    { permission: 'edit', persisted: false },
    { permission: 'ask', persisted: true },
    { agent: 'claude', permission: 'read-only', persisted: true },
    { permission: 'read-only', persisted: true, sessions: {} },
  ]) {
    const { prewarmer, calls } = setup(cfg);
    prewarmer.schedule();
    await Bun.sleep(25);
    expect(calls).toHaveLength(0);
  }

  const persisted = setup({ permission: 'edit', persisted: true });
  persisted.prewarmer.schedule();
  await Bun.sleep(30);
  expect(persisted.calls).toHaveLength(1);
  expect(persisted.calls[0].opts.artifactOutput).toBe(`/home/u/.stasiunai/artifacts/${persisted.conv.id}/output`);
});
