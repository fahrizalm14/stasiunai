// Defaults of a chat started on the phone: the same project → Mac order the host uses.
import type { HostProjectSummary, HostWorkspaceSnapshot } from '../core/remote/host-manager.js';
import { resolveModelEffort } from './model-menu.js';
import type { AgentId, AppState, Conversation, EffortLevel, PermissionPreset } from './state.js';

const AGENTS: readonly AgentId[] = ['claude', 'codex', 'agy'];
const EFFORTS: readonly EffortLevel[] = ['low', 'medium', 'high', 'max'];
const PERMISSIONS: readonly PermissionPreset[] = ['read-only', 'ask', 'edit'];

export function toPermission(value: unknown): PermissionPreset | undefined {
  return PERMISSIONS.find(permission => permission === value);
}

export function toAgent(value: string | null | undefined): AgentId | undefined {
  return AGENTS.find(agent => agent === value);
}

export function toEffort(value: string | null | undefined): EffortLevel | undefined {
  return EFFORTS.find(effort => effort === value);
}

/** Show the Mac's catalogs through the same state the desktop model menu reads. */
export function applyModelCatalogs(state: AppState, catalogs: HostWorkspaceSnapshot['models']): void {
  for (const agent of AGENTS) {
    const catalog = catalogs?.[agent];
    state.modelsByAgent[agent] = (catalog?.models ?? []).map(model => ({
      id: model.id,
      label: model.label,
      efforts: model.efforts.flatMap(effort => toEffort(effort) ?? []),
    }));
    state.defaultModels[agent] = catalog?.defaultModel ?? '';
    state.loadingModels[agent] = false;
  }
}

/** Point a draft at the default agent, model and effort of its project or the Mac. */
export function applyDraftDefaults(
  conv: Conversation,
  state: AppState,
  project: HostProjectSummary | undefined,
  settings: HostWorkspaceSnapshot['settings'] | null,
): void {
  const globalAgent = toAgent(settings?.defaultAgent) ?? 'claude';
  const wanted = toAgent(project?.defaultAgent) ?? globalAgent;
  const agent = state.modelsByAgent[wanted].length
    ? wanted : AGENTS.find(id => state.modelsByAgent[id].length) ?? wanted;
  const models = state.modelsByAgent[agent];
  // A default model belongs to one agent's catalog.
  const candidates = [
    agent === wanted ? project?.defaultModel : null,
    agent === globalAgent ? settings?.defaultModel : null,
    state.defaultModels[agent],
  ];
  const model = candidates.map(id => models.find(item => item.id === id)).find(Boolean) ?? models[0];
  const effort = toEffort(project?.defaultEffort) ?? toEffort(settings?.defaultEffort) ?? 'medium';
  conv.activeAgent = agent;
  conv.activeModel = model?.id ?? '';
  conv.activeEffort = model ? resolveModelEffort(model, effort) : effort;
}
