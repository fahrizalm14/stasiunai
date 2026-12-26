import { expect, test } from 'bun:test';
import * as agy from '../../src/core/agents/agy.js';
import * as codex from '../../src/core/agents/codex.js';
import { loadAgentModels } from '../../src/ui/agents.js';
import { createFakePlatform } from '../../src/platform/fake.js';

const HOME = '/home/stasiunai';
const CODEX_JS = `${HOME}/.bun/install/global/node_modules/@openai/codex/bin/codex.js`;
const CODEX_BUN = `${HOME}/.bun/bin/bun`;
const CODEX_CACHE = `${HOME}/.codex/models_cache.json`;
const CODEX_CONFIG = `${HOME}/.codex/config.toml`;

async function rejection(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => { throw new Error('expected a rejection'); },
    (error: unknown) => error,
  );
}

test('a missing Antigravity CLI rejects with ECLIMISSING instead of an empty or static list', async () => {
  const platform = createFakePlatform({ installedClis: false });
  expect(await rejection(agy.listModels(platform))).toMatchObject({ code: 'ECLIMISSING', cli: 'agy' });
});

test('a missing Codex CLI ignores the model cache and the configured default', async () => {
  const platform = createFakePlatform({
    installedClis: false,
    files: {
      [CODEX_CACHE]: '{"models":[{"slug":"cached-model"}]}',
      [CODEX_CONFIG]: 'model = "gpt-6.2-sol"\n',
    },
  });
  expect(await rejection(codex.listModels(platform))).toMatchObject({ code: 'ECLIMISSING', cli: 'codex' });
  expect(await rejection(loadAgentModels(platform, 'codex'))).toMatchObject({ code: 'ECLIMISSING' });
});

test('a missing Codex CLI with a cache left behind shows as missing, and Periksa lagi finds it after install', async () => {
  const platform = createFakePlatform({
    installedClis: false,
    files: { [CODEX_CACHE]: '{"models":[{"slug":"cached-model"}]}' },
  });
  expect(await rejection(loadAgentModels(platform, 'codex'))).toMatchObject({ code: 'ECLIMISSING' });

  await platform.fs.mkdirp(CODEX_BUN.slice(0, CODEX_BUN.lastIndexOf('/')));
  await platform.fs.writeText(CODEX_BUN, '');
  await platform.fs.mkdirp(CODEX_JS.slice(0, CODEX_JS.lastIndexOf('/')));
  await platform.fs.writeText(CODEX_JS, '');
  const { models } = await loadAgentModels(platform, 'codex', false, { refresh: true });
  expect(models.map(model => model.id)).toContain('cached-model');
});

test('with all three CLIs missing, every agent rejects with its own ECLIMISSING', async () => {
  const platform = createFakePlatform({ installedClis: false });
  for (const agent of ['claude', 'codex', 'agy'] as const) {
    expect(await rejection(loadAgentModels(platform, agent))).toMatchObject({ code: 'ECLIMISSING', cli: agent });
  }
});

test('Periksa lagi finds an Antigravity CLI installed after the first check', async () => {
  const platform = createFakePlatform({ installedClis: false });
  expect(await rejection(loadAgentModels(platform, 'agy'))).toMatchObject({ code: 'ECLIMISSING' });

  await platform.fs.mkdirp(`${HOME}/.local/bin`);
  await platform.fs.writeText(`${HOME}/.local/bin/agy`, '');
  const { models } = await loadAgentModels(platform, 'agy', false, { refresh: true });
  expect(models.length).toBeGreaterThan(0);
});

test('a CLI at its default location still lists its models', async () => {
  const platform = createFakePlatform();
  const { models } = await loadAgentModels(platform, 'agy');
  expect(models.length).toBeGreaterThan(0);
  const codexModels = await loadAgentModels(platform, 'codex');
  expect(codexModels.models[0]?.id).toBe('gpt-6.2-sol');
});
