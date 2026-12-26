import { t } from '../core/i18n/index.js';
// Agent metadata and access to real or explicitly selected demo streams.

import { listDemoModels, runDemoAgent } from './demo.js';
import * as claude from '../core/agents/claude.js';
import * as codex from '../core/agents/codex.js';
import * as agy from '../core/agents/agy.js';
import { EFFORTS as MODEL_EFFORTS, isSelectableCodexModel, readCodexDefaultModel } from '../core/agents/models.js';
import type { Model } from '../core/agents/models.js';
import type { AgentId, EffortLevel, PermissionPreset } from './state.js';
import type { Platform } from '../platform/contract.js';
import type { AgentOptions } from '../core/agents/common.js';

export type { AgentId, EffortLevel, PermissionPreset } from './state.js';
export type ModelInfo = Model;

const adapters = { claude, codex, agy };

export const AGENTS = [
  { id: 'claude' as AgentId, label: 'Claude Code', shortLabel: 'Claude' },
  { id: 'codex' as AgentId, label: 'Codex', shortLabel: 'Codex' },
  { id: 'agy' as AgentId, label: 'Antigravity', shortLabel: 'Antigravity' },
];

export const EFFORTS = [
  { id: 'low' as EffortLevel, get label() { return t('extra.localization.0'); }, shortLabel: 'Low' },
  { id: 'medium' as EffortLevel, get label() { return t('extra.localization.1'); }, shortLabel: 'Med' },
  { id: 'high' as EffortLevel, get label() { return t('extra.localization.2'); }, shortLabel: 'High' },
  { id: 'max' as EffortLevel, get label() { return t('extra.localization.3'); }, shortLabel: 'Max' },
];

/** Plan only reads; Tanya asks before each action outside the auto-allowed set; Auto has full access.
 * The retired "full" preset is not offered. */
export const PERMISSIONS = [
  { id: 'read-only' as PermissionPreset, label: 'Plan' },
  { id: 'ask' as PermissionPreset, label: 'Tanya', settingsLabel: 'Tanya (terbatas pada worktree Codex dan Antigravity serta agen remote)' },
  { id: 'edit' as PermissionPreset, label: 'Auto' },
];

/** Get human-readable label for an agent ID. */
export function getAgentLabel(agentId: string): string {
  return AGENTS.find((a) => a.id === agentId)?.label || agentId;
}

/** @param options `refresh` skips the adapter cache. */
export async function loadAgentModels(
  platform: Platform,
  agent: AgentId,
  isDemo: boolean = false,
  { refresh = false }: {refresh?: boolean} = {},
): Promise<{models: ModelInfo[], defaultModel: string}> {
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

export function startAgentTurn(
  platform: Platform,
  agent: AgentId,
  params: AgentOptions,
  isDemo: boolean = false,
) {
  return isDemo ? runDemoAgent(agent, params) : adapters[agent].run(platform, params);
}

/** Pre-warm an idle CLI process ahead of the next turn when the adapter supports it. */
export function prewarmAgentTurn(
  platform: Platform,
  agent: AgentId,
  params: Partial<AgentOptions>,
  isDemo: boolean = false,
) {
  const adapter = adapters[agent];
  if (isDemo || !adapter || !('prewarm' in adapter)) return Promise.resolve(false);
  return adapter.prewarm(platform, params as AgentOptions);
}

/** Follow a turn the host still owns (replaying its buffered output first). Never spawns a process. */
export function attachAgentTurn(
  platform: Platform,
  agent: AgentId,
  params: AgentOptions,
) {
  return adapters[agent].attach(platform, params);
}
