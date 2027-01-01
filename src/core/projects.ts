import { ensureProjectStorage, projectStoragePath } from './project-storage.js';
import type { Platform } from '../platform/contract.js';
import type { NewProject, openStore } from './store/repo.js';
import type { ProjectFields, ProjectRecord } from './store/records.js';
import type { AgentId } from './types.js';
import { field, isRecord } from './untrusted.js';
import { parseCommandLine } from './worktree-setup.js';

type Store = Awaited<ReturnType<typeof openStore>>;

export type EffortLevel = 'low' | 'medium' | 'high' | 'max';
export type PermissionPreset = 'read-only' | 'edit' | 'ask';

export const DEFAULTS_SETTING = 'defaults';
const WORKTREE_POLICIES: readonly string[] = ['ask', 'auto'];
const AGENT_VALUES: readonly string[] = ['claude', 'codex', 'agy'];
const EFFORT_VALUES: readonly string[] = ['low', 'medium', 'high', 'max'];
const PERMISSION_VALUES: readonly string[] = ['read-only', 'edit', 'ask'];

/** Global defaults saved by the settings screen. Values are read as data, so each one is checked. */
interface DefaultsSetting {
  agent?: AgentId;
  model?: string;
  effort?: EffortLevel;
  permission?: PermissionPreset;
  cwd?: string;
  remote?: boolean;
}

/** A project row whose stored choices are narrowed to the values the app understands. */
export interface ProjectView extends Omit<ProjectRecord, 'defaultAgent' | 'defaultEffort' | 'permission'> {
  defaultAgent: AgentId | null;
  defaultEffort: EffortLevel | null;
  permission: PermissionPreset | null;
}

/** Keep a stored value only when it is one of the allowed names; anything else reads as missing. */
function oneOf<T extends string>(value: unknown, allowed: readonly string[]): T | undefined {
  return typeof value === 'string' && allowed.includes(value) ? (value as T) : undefined;
}

function projectView(record: ProjectRecord): ProjectView {
  return {
    ...record,
    defaultAgent: oneOf<AgentId>(record.defaultAgent, AGENT_VALUES) ?? null,
    defaultEffort: oneOf<EffortLevel>(record.defaultEffort, EFFORT_VALUES) ?? null,
    permission: oneOf<PermissionPreset>(record.permission, PERMISSION_VALUES) ?? null,
  };
}

function checkWorktreePolicy(patch: Partial<ProjectFields>): void {
  if (patch.worktreePolicy !== undefined && !WORKTREE_POLICIES.includes(patch.worktreePolicy)) {
    throw new Error('Kebijakan worktree proyek tidak valid.');
  }
  if (patch.worktreeCarryChanges !== undefined && typeof patch.worktreeCarryChanges !== 'boolean') {
    throw new Error('Opsi membawa perubahan lokal tidak valid.');
  }
  if (patch.setupCommand !== undefined && patch.setupCommand !== null && patch.setupCommand !== '') {
    try {
      if (typeof patch.setupCommand !== 'string') throw new Error('invalid');
      parseCommandLine(patch.setupCommand);
    } catch {
      throw new Error('Perintah setup proyek tidak valid.');
    }
  }
}

/** True when a thrown value is a filesystem error with the given code, or its message starts with it. */
function isErrorCode(error: unknown, code: string): boolean {
  if (field(error, 'code') === code) return true;
  const message = field(error, 'message');
  return typeof message === 'string' && message.startsWith(code);
}

/** Read a stored string setting, or undefined for anything else. */
function textSetting(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

/** Read a stored boolean setting, or undefined for anything else. */
function flagSetting(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined;
}

function readDefaults(saved: unknown): DefaultsSetting {
  if (!isRecord(saved)) return {};
  return {
    agent: oneOf<AgentId>(saved.agent, AGENT_VALUES),
    model: textSetting(saved.model),
    effort: oneOf<EffortLevel>(saved.effort, EFFORT_VALUES),
    permission: oneOf<PermissionPreset>(saved.permission, PERMISSION_VALUES),
    cwd: textSetting(saved.cwd),
    remote: flagSetting(saved.remote),
  };
}

export function createProjectService(platform: Platform, store: Store) {
  async function validatePath(path: string | undefined): Promise<void> {
    if (!path?.trim() || !await platform.fs.exists(path)) {
      throw new Error('Folder proyek tidak ditemukan.');
    }
    try {
      // The platform exposes existence checks and directory listing, without stat.
      await platform.fs.list(path);
    } catch (error) {
      if (!['ENOENT', 'ENOTDIR'].some(code => isErrorCode(error, code))) throw error;
      throw new Error('Folder proyek tidak ditemukan.', { cause: error });
    }
  }

  return {
    async list({ archived = false }: { archived?: boolean | null } = {}): Promise<ProjectView[]> {
      const rows = await store.listProjects({ archived });
      return rows.map(projectView);
    },
    listFolders(projectId: string) { return store.listProjectFolders(projectId); },
    async addFolder(projectId: string, path: string, name?: string) {
      await validatePath(path);
      return store.addProjectFolder(projectId, path, name);
    },
    async create(input: NewProject) {
      if (input.path) await validatePath(input.path);
      checkWorktreePolicy(input);
      const id = input.id ?? crypto.randomUUID();
      const home = await platform.fs.home();
      try { await ensureProjectStorage(platform, projectStoragePath(home, id), !input.path); }
      catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        const label = input.path ? 'Penyimpanan proyek' : 'Workspace proyek';
        throw new Error(`${label} tidak dapat disiapkan. ${detail} Setelah folder diperbaiki, coba lagi.`);
      }
      return store.createProject({ ...input, id });
    },
    async update(id: string, patch: Partial<ProjectFields>, beforeSave?: () => void) {
      if (patch.path) await validatePath(patch.path);
      checkWorktreePolicy(patch);
      beforeSave?.();
      return store.updateProject(id, patch);
    },
    archive(id: string, archived = true) { return store.updateProject(id, { archived }); },
    /**
     * Global settings and project overrides use the same keys as agent options.
     * The composer can apply per-message choices over the returned object.
     */
    async resolveDefaults(projectId?: string | null) {
      const [saved, project] = await Promise.all([
        store.getSetting(DEFAULTS_SETTING), projectId == null ? null : store.getProject(projectId),
      ]);
      const global = readDefaults(saved);
      const view = project ? projectView(project) : null;
      return {
        agent: view?.defaultAgent ?? global.agent ?? 'claude',
        model: view?.defaultModel ?? global.model,
        effort: view?.defaultEffort ?? global.effort ?? 'medium',
        permission: view?.permission ?? global.permission ?? 'edit',
        cwd: view ? view.path || (view.internalPath ? `${view.internalPath}/workspace` : undefined) : global.cwd ?? '~',
        remote: view?.remote ?? global.remote ?? false,
      };
    },
  };
}
