// Model choices shared with a paired phone: what this Mac offers, and how a choice from the phone is applied.
import type { HostModelCatalog, HostProjectSummary } from '../core/remote/host-manager.js';
import type { AgentId, AppState, Conversation, EffortLevel } from './state.js';

const AGENTS: readonly AgentId[] = ['claude', 'codex', 'agy'];

export interface RemoteModelChoice {
  agent: AgentId;
  model: string;
  effort: EffortLevel;
}

/** Catalogs already loaded on this Mac. An agent without models is left out, so a phone cannot pick it. */
export function remoteModelCatalogs(state: AppState): Record<string, HostModelCatalog> {
  const catalogs: Record<string, HostModelCatalog> = {};
  for (const agent of AGENTS) {
    const models = state.modelsByAgent[agent];
    if (!models.length || state.missingClis[agent]) continue;
    catalogs[agent] = {
      models: models.map(model => ({ id: model.id, label: model.label, efforts: [...(model.efforts ?? [])] })),
      defaultModel: state.defaultModels[agent] ?? '',
    };
  }
  return catalogs;
}

export function remoteProjects(state: AppState, commitOf: (path: string) => string | null = () => null): HostProjectSummary[] {
  return state.projects.filter(project => !project.archived).map(project => {
    const label = commitOf(project.path);
    return {
      id: project.id,
      name: project.name,
      path: project.path || (project.internalPath ? `${project.internalPath}/workspace` : ''),
      defaultAgent: project.defaultAgent,
      defaultModel: project.defaultModel,
      defaultEffort: project.defaultEffort,
      permission: project.permission,
      ...(label !== null ? { git: { label } } : {}),
    };
  });
}

/** Check a choice sent by a phone against the loaded catalogs. Returns null when it is not offered here. */
export function parseModelChoice(state: AppState, payload: Record<string, unknown>): RemoteModelChoice | null {
  const agent = AGENTS.find(id => id === payload.agent);
  if (!agent || state.missingClis[agent]) return null;
  const model = state.modelsByAgent[agent].find(item => item.id === payload.model);
  if (!model) return null;
  // A model without effort levels ignores the value, so any known fallback is fine.
  if (!model.efforts?.length) return { agent, model: model.id, effort: 'medium' };
  const effort = model.efforts.find(item => item === payload.effort);
  return effort ? { agent, model: model.id, effort } : null;
}

export function applyModelChoice(conv: Conversation, choice: RemoteModelChoice): void {
  const sameModel = conv.activeAgent === choice.agent && conv.activeModel === choice.model;
  conv.configuredModel = Boolean(conv.configuredModel) && sameModel;
  conv.activeAgent = choice.agent;
  conv.activeModel = choice.model;
  conv.activeEffort = choice.effort;
}
