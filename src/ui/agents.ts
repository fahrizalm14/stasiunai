import { t } from '../core/i18n/index.js';
// Agent metadata and access to real or explicitly selected demo streams.

import { listDemoModels, runDemoAgent } from './demo.js';
import * as claude from '../core/agents/claude.js';
import * as codex from '../core/agents/codex.js';
import * as agy from '../core/agents/agy.js';
import { EFFORTS as MODEL_EFFORTS, isSelectableCodexModel, readCodexDefaultModel } from '../core/agents/models.js';

/** @typedef {import('./state.js').AgentId} AgentId */
/** @typedef {import('./state.js').EffortLevel} EffortLevel */
/** @typedef {import('./state.js').PermissionPreset} PermissionPreset */
/** @typedef {{ id: string, label: string, efforts: EffortLevel[],
 *   variants?: Partial<Record<EffortLevel, string>> }} ModelInfo */

const adapters = { claude, codex, agy };

export const AGENTS = [
  { id: /** @type {AgentId} */ ('claude'), label: 'Claude Code', shortLabel: 'Claude' },
  { id: /** @type {AgentId} */ ('codex'), label: 'Codex', shortLabel: 'Codex' },
  { id: /** @type {AgentId} */ ('agy'), label: 'Antigravity', shortLabel: 'Antigravity' },
];

export const EFFORTS = [
  { id: /** @type {EffortLevel} */ ('low'), get label() { return t('extra.localization.0'); }, shortLabel: 'Low' },
  { id: /** @type {EffortLevel} */ ('medium'), get label() { return t('extra.localization.1'); }, shortLabel: 'Med' },
  { id: /** @type {EffortLevel} */ ('high'), get label() { return t('extra.localization.2'); }, shortLabel: 'High' },
  { id: /** @type {EffortLevel} */ ('max'), get label() { return t('extra.localization.3'); }, shortLabel: 'Max' },
];

/** Plan only reads; Tanya asks before each action outside the auto-allowed set; Auto has full access.
 * The retired "full" preset is not offered. */
export const PERMISSIONS = [
  { id: /** @type {PermissionPreset} */ ('read-only'), label: 'Plan' },
  { id: /** @type {PermissionPreset} */ ('ask'), label: 'Tanya', settingsLabel: 'Tanya (terbatas pada worktree Codex dan Antigravity serta agen remote)' },
  { id: /** @type {PermissionPreset} */ ('edit'), label: 'Auto' },
];

/**
 * Get human-readable label for an agent ID.
 * @param {string} agentId
 * @returns {string}
 */
export function getAgentLabel(agentId) {
  return AGENTS.find((a) => a.id === agentId)?.label || agentId;
}

/** @param {import('../platform/contract.js').Platform} platform
 * @param {AgentId} agent
 * @param {boolean} [isDemo] @param {{refresh?: boolean}} [options] `refresh` skips the adapter cache.
 * @returns {Promise<{models: ModelInfo[], defaultModel: string}>} */
export async function loadAgentModels(platform, agent, isDemo = false, { refresh = false } = {}) {
  if (agent === 'codex' && !isDemo) {
    const [catalog, config] = await Promise.allSettled([codex.listModels(platform, { refresh }), readCodexDefaultModel(platform)]);
    const models = catalog.status === 'fulfilled' ? catalog.value : [];
    const configured = config.status === 'fulfilled' ? config.value : '';
    const defaultModel = configured && isSelectableCodexModel({ slug: configured }) ? configured : '';
    if (defaultModel && !models.some(model => model.id === defaultModel)) {
      const explicitModel = { id: defaultModel, label: defaultModel, efforts: [...MODEL_EFFORTS] };
      return { models: [explicitModel, ...models], defaultModel };
    }
    if (catalog.status === 'rejected') throw catalog.reason;
    if (!models.length) throw new Error('Katalog model kosong.');
    return { models, defaultModel };
  }

  const models = isDemo ? await listDemoModels(agent) : await adapters[agent].listModels(platform, { refresh });
  if (!models.length) throw new Error('Katalog model kosong.');
  const defaultId = { claude: 'sonnet', codex: 'gpt-6.2-sol', agy: 'gemini-4-neon-medium' }[agent];
  const preferred = models.find(model => model.id === defaultId || model.variants?.medium === defaultId);
  if (!preferred) return { models, defaultModel: '' };
  return {
    models: models.map(model => model === preferred ? { ...model, id: defaultId } : model),
    defaultModel: defaultId,
  };
}

/**
 * @param {import('../platform/contract.js').Platform} platform
 * @param {AgentId} agent
 * @param {import('../core/agents/common.js').AgentOptions} params
 * @param {boolean} isDemo
 */
export function startAgentTurn(platform, agent, params, isDemo = false) {
  return isDemo ? runDemoAgent(agent, params) : adapters[agent].run(platform, params);
}

/**
 * Pre-warm an idle CLI process ahead of the next turn when the adapter supports it.
 * @param {import('../platform/contract.js').Platform} platform @param {AgentId} agent
 * @param {Partial<import('../core/agents/common.js').AgentOptions>} params @param {boolean} [isDemo]
 */
export function prewarmAgentTurn(platform, agent, params, isDemo = false) {
  const adapter = /** @type {any} */ (adapters[agent]);
  if (isDemo || !adapter?.prewarm) return Promise.resolve(false);
  return adapter.prewarm(platform, params);
}

/**
 * Follow a turn the host still owns (replaying its buffered output first). Never spawns a process.
 * @param {import('../platform/contract.js').Platform} platform @param {AgentId} agent
 * @param {import('../core/agents/common.js').AgentOptions} params
 */
export function attachAgentTurn(platform, agent, params) {
  return adapters[agent].attach(platform, params);
}
