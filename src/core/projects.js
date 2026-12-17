/** @typedef {import('../platform/contract.js').Platform} Platform */
/** @typedef {Awaited<ReturnType<typeof import('./store/repo.js').openStore>>} Store */
/** @typedef {import('./store/repo.js').ProjectFields} ProjectFields */

import { parseCommandLine } from './worktree-setup.js';

export const DEFAULTS_SETTING = 'defaults';
const WORKTREE_POLICIES = ['ask', 'auto'];

/** @param {Partial<ProjectFields>} patch */
function checkWorktreePolicy(patch) {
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

/** @param {Platform} platform @param {Store} store */
export function createProjectService(platform, store) {
  /** @param {string} path */
  async function validatePath(path) {
    if (!path?.trim() || !await platform.fs.exists(path)) {
      throw new Error('Folder proyek tidak ditemukan.');
    }
    try {
      // The platform exposes existence checks and directory listing, without stat.
      await platform.fs.list(path);
    } catch (error) {
      if (!['ENOENT', 'ENOTDIR'].some(code => error?.code === code || error?.message?.startsWith(code))) throw error;
      throw new Error('Folder proyek tidak ditemukan.', { cause: error });
    }
  }

  return {
    /** @param {{archived?: boolean | null}} [options] */
    list({ archived = false } = {}) { return store.listProjects({ archived }); },
    /** @param {ProjectFields} input */
    async create(input) {
      await validatePath(input.path);
      checkWorktreePolicy(input);
      return store.createProject(input);
    },
    /** @param {string} id @param {Partial<ProjectFields>} patch */
    async update(id, patch) {
      if (patch.path !== undefined) await validatePath(patch.path);
      checkWorktreePolicy(patch);
      return store.updateProject(id, patch);
    },
    /** @param {string} id @param {boolean} [archived] */
    archive(id, archived = true) { return store.updateProject(id, { archived }); },
    /**
     * Global settings and project overrides use the same keys as agent options.
     * The composer can apply per-message choices over the returned object.
     * @param {string | null} [projectId]
     */
    async resolveDefaults(projectId) {
      const [global, project] = await Promise.all([
        store.getSetting(DEFAULTS_SETTING), projectId == null ? null : store.getProject(projectId),
      ]);
      return {
        agent: project?.defaultAgent ?? global?.agent ?? 'claude',
        model: project?.defaultModel ?? global?.model,
        effort: project?.defaultEffort ?? global?.effort ?? 'medium',
        permission: project?.permission ?? global?.permission ?? 'edit',
        cwd: project?.path ?? global?.cwd ?? '~',
        remote: project?.remote ?? global?.remote ?? false,
      };
    },
  };
}
