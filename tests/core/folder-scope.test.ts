import { describe, expect, test } from 'bun:test';
import {
  evaluateScopeSupport,
  explainWorktreeNonGitExclusions,
  formatScopePillLabel,
  isScopeLocked,
  normalizeScopeLocations,
  resolveFolderScope,
  type ScopeFolder,
  type ScopeProjectRef,
} from '../../src/core/folder-scope.js';
import { buildArgs as buildClaudeArgs } from '../../src/core/agents/claude.js';
import { buildArgs as buildCodexArgs } from '../../src/core/agents/codex.js';
import { buildAcpArgs as buildAgyAcpArgs, buildArgs as buildAgyArgs } from '../../src/core/agents/agy.js';

const project: ScopeProjectRef = {
  id: 'proj-1',
  name: 'Portal',
  path: '/repo/web',
  internalPath: '/home/user/.stasiunai/projects/proj-1',
};

const fourFolders: ScopeFolder[] = [
  { id: 'f-api', name: 'api', path: '/repo/api', primary: false, position: 0, isGit: true, branch: 'main' },
  { id: 'f-web', name: 'web', path: '/repo/web', primary: true, position: 1, isGit: true, branch: 'dev' },
  { id: 'f-docs', name: 'docs', path: '/repo/docs', primary: false, position: 2, isGit: false, branch: null },
  { id: 'f-mobile', name: 'mobile', path: '/repo/mobile', primary: false, position: 3, isGit: true, branch: 'feat/x' },
];

describe('resolveFolderScope', () => {
  test('empty project defaults to built-in workspace path', () => {
    const resolved = resolveFolderScope(project, [], null);
    expect(resolved.isEmptyProject).toBe(true);
    expect(resolved.valid).toBe(true);
    expect(resolved.cwd).toBe('/home/user/.stasiunai/projects/proj-1/workspace');
    expect(resolved.additionalDirs).toEqual([]);
    expect(resolved.locations).toEqual(['/home/user/.stasiunai/projects/proj-1/workspace']);
  });

  test('new chat in foldered project uses the workspace and includes all folders in project order', () => {
    const resolved = resolveFolderScope(project, fourFolders, null);
    expect(resolved.valid).toBe(true);
    expect(resolved.cwd).toBe(`${project.internalPath}/workspace`);
    expect(resolved.additionalDirs).toEqual(['/repo/api', '/repo/web', '/repo/docs', '/repo/mobile']);
    expect(resolved.selectedIds).toEqual(['f-api', 'f-web', 'f-docs', 'f-mobile']);
    expect(resolveFolderScope(project, fourFolders)).toEqual(resolved);
  });

  test('a primary flag cannot reorder the selection', () => {
    const resolved = resolveFolderScope(project, fourFolders, ['f-mobile', 'f-api', 'f-web']);
    expect(resolved.valid).toBe(true);
    expect(resolved.cwd).toBe(`${project.internalPath}/workspace`);
    expect(resolved.additionalDirs).toEqual(['/repo/api', '/repo/web', '/repo/mobile']);
    expect(resolved.selectedIds).toEqual(['f-api', 'f-web', 'f-mobile']);
  });

  test('narrowing the scope keeps the workspace and excludes other repositories', () => {
    const resolved = resolveFolderScope(project, fourFolders, ['f-mobile', 'f-docs']);
    expect(resolved.valid).toBe(true);
    expect(resolved.cwd).toBe(`${project.internalPath}/workspace`);
    expect(resolved.additionalDirs).toEqual(['/repo/docs', '/repo/mobile']);
    expect(resolved.locations).not.toContain('/repo/web');
  });

  test('empty selection uses the whole project but stale IDs never expand access', () => {
    expect(resolveFolderScope(project, fourFolders, [])).toEqual(resolveFolderScope(project, fourFolders));
    expect(resolveFolderScope(project, fourFolders, ['missing']).valid).toBe(false);
  });
});

describe('evaluateScopeSupport capability matrix', () => {
  const agents = ['claude', 'codex', 'agy'] as const;

  test('supports multi-folder Plan (read-only) with isolation note and without escalating writes', () => {
    for (const agent of agents) {
      const support = evaluateScopeSupport({
        agent,
        permission: 'read',
        additionalDirs: ['/repo/api'],
      });
      expect(support.supported).toBe(true);
      expect(support.readOnly).toBe(true);
      expect(support.protectWrites).toBe(false);
      expect(support.note).toContain('tidak menjamin isolasi baca');
    }
  });

  test('enforces protectWrites for multi-folder Tanya (ask) while keeping project Auto (edit) unrestricted', () => {
    for (const agent of agents) {
      const askSupport = evaluateScopeSupport({
        agent,
        permission: 'ask',
        additionalDirs: ['/repo/api', '/repo/docs'],
      });
      expect(askSupport.supported).toBe(true);
      expect(askSupport.readOnly).toBe(false);
      expect(askSupport.protectWrites).toBe(true);

      const autoSupport = evaluateScopeSupport({
        agent,
        permission: 'edit',
        additionalDirs: ['/repo/api', '/repo/docs'],
      });
      expect(autoSupport.supported).toBe(true);
      expect(autoSupport.readOnly).toBe(false);
      expect(autoSupport.protectWrites).toBe(false);
    }
  });
});

describe('scope labels, locking, non-Git worktree exclusions, and normalization', () => {
  test('formatScopePillLabel distinguishes empty, single-folder, multi-folder, and implicit whole project', () => {
    expect(formatScopePillLabel(project, [], null).text).toBe('Workspace proyek');
    expect(formatScopePillLabel(project, [fourFolders[1]], ['f-web']).text).toBe('web');
    expect(formatScopePillLabel(project, fourFolders, ['f-web', 'f-api']).text).toBe('2 dari 4 folder');
    const emptySel = formatScopePillLabel(project, fourFolders, []);
    expect(emptySel.text).toBe('4 dari 4 folder');
  });

  test('isScopeLocked locks when session, message, or worktree exists', () => {
    expect(isScopeLocked({ sessions: {}, messages: [] })).toBe(false);
    expect(isScopeLocked({ sessions: { claude: 's-1' }, messages: [] })).toBe(true);
    expect(isScopeLocked({ sessions: {}, messages: [{ role: 'user' }] })).toBe(true);
    expect(isScopeLocked({ sessions: {}, messages: [], worktree: { path: '/wt' } })).toBe(true);
  });

  test('explainWorktreeNonGitExclusions reports mixed and non-Git-only selections', () => {
    expect(explainWorktreeNonGitExclusions([fourFolders[0], fourFolders[1]]).message).toBeNull();
    const mixed = explainWorktreeNonGitExclusions([fourFolders[1], fourFolders[2]]);
    expect(mixed.hasGit).toBe(true);
    expect(mixed.nonGitFolders.map(f => f.name)).toEqual(['docs']);
    expect(mixed.message).toContain('docs');
    expect(mixed.message).toContain('dikecualikan');

    const nonGitOnly = explainWorktreeNonGitExclusions([fourFolders[2]]);
    expect(nonGitOnly.hasGit).toBe(false);
    expect(nonGitOnly.message).toContain('bukan repositori Git');
  });

  test('normalizeScopeLocations deduplicates and sorts consistently', () => {
    expect(normalizeScopeLocations(['/repo/web/', '/repo/api', '/repo/web', '', null])).toEqual([
      '/repo/api',
      '/repo/web',
    ]);
  });
});

describe('CLI adapter additionalDirs and write boundary flags', () => {
  test('Claude buildArgs passes deduplicated --add-dir excluding cwd', () => {
    const args = buildClaudeArgs({
      prompt: 'halo',
      cwd: '/repo/web',
      permission: 'edit',
      protectWrites: true,
      additionalDirs: ['/repo/web', '/repo/api', '/repo/docs', '/repo/api'],
    });
    const addDirs: string[] = [];
    for (let i = 0; i < args.length; i++) {
      if (args[i] === '--add-dir') addDirs.push(args[i + 1]);
    }
    expect(addDirs).toEqual(['/repo/api', '/repo/docs']);
  });

  test('Codex buildArgs passes deduplicated writable_roots for multi-folder write modes', () => {
    const args = buildCodexArgs({
      prompt: 'halo',
      cwd: '/repo/web',
      permission: 'edit',
      protectWrites: true,
      additionalDirs: ['/repo/api', '/repo/docs', '/repo/api'],
    });
    expect(args).toContain('workspace-write');
    expect(args).toContain('-C');
    expect(args).toContain('/repo/web');
    expect(args).toContain('sandbox_workspace_write.writable_roots=["/repo/api","/repo/docs"]');
  });

  test('Antigravity buildArgs and buildAcpArgs pass --add-dir and enforce --sandbox when protectWrites is set', () => {
    const args = buildAgyArgs({
      prompt: 'halo',
      cwd: '/repo/web',
      permission: 'edit',
      protectWrites: true,
      additionalDirs: ['/repo/api', '/repo/docs', '/repo/web'],
    });
    expect(args).toContain('--sandbox');
    expect(args).toContain('--add-dir=/repo/web');
    expect(args).toContain('--add-dir=/repo/api');
    expect(args).toContain('--add-dir=/repo/docs');
    expect(args.filter(arg => arg === '--add-dir=/repo/web')).toHaveLength(1);

    const acpArgs = buildAgyAcpArgs({
      prompt: '',
      cwd: '/repo/web',
      permission: 'edit',
      protectWrites: true,
      additionalDirs: ['/repo/api'],
    });
    expect(acpArgs).toContain('--add-dir=/repo/api');
  });
});
