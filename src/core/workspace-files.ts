import type { Platform } from '../platform/contract.js';
import { collectConversationArtifacts, getDeliveryKind, safeArtifactName, snapshotArtifactVersion, type ArtifactConversation, type ArtifactSnapshot } from './artifacts.js';
import { pruneApprovedVersions, type RetentionRepo } from './artifact-retention.js';
import { checkedArtifactPath, normalizePath, SNAPSHOT_DIR, UPLOADS_DIR } from './artifact-paths.js';
import { isInsidePath, realPath } from './scoped-files.js';
import type { ArtifactVersionInput, ArtifactVersionRow } from './store/workspace.js';
import type { ProjectRecord, MessageRecord } from './store/records.js';

/** The store calls the workspace service needs. */
export interface WorkspaceRepo extends Partial<RetentionRepo> {
  listArtifactVersions(conversationId: string): Promise<ArtifactVersionRow[]>;
  getProject(id: string): Promise<ProjectRecord | null>;
  addConversationFile(conversationId: string, path: string): Promise<unknown>;
  addArtifactVersion(input: ArtifactVersionInput): Promise<number | null>;
  listMessages(conversationId: string): Promise<MessageRecord[]>;
  listWorkspaceCleanup(): Promise<{ path: string }[]>;
  isWorkspaceCleanupPending(path: string): Promise<boolean>;
  finishWorkspaceCleanup(path: string): Promise<unknown>;
}

export interface WorkspaceConversation extends ArtifactConversation {
  id: string;
  projectId?: string | null;
}

export interface ArtifactVersionListing extends ArtifactVersionRow {
  projectRoot: string;
}

export interface WorkspaceFiles {
  list(conversationId: string, home: string): Promise<ArtifactVersionListing[]>;
  capture(conversation: WorkspaceConversation): Promise<void>;
  beforeDelete(conversationId: string): Promise<void>;
  retryCleanup(): Promise<number>;
}

function managedPath(home: string, path: string): boolean {
  return normalizePath(path) === path && [SNAPSHOT_DIR, UPLOADS_DIR].some(dir => isInsidePath(`${home}/${dir}`, path));
}

async function removeManagedFile(platform: Platform, home: string, path: string): Promise<void> {
  if (!managedPath(home, path)) throw new Error('Path penyimpanan percakapan tidak valid.');
  if (!await platform.fs.exists(path)) return;
  const canonical = await checkedArtifactPath(platform, path, { home }, { file: true });
  const root = await realPath(platform, home);
  if (canonical !== root + path.slice(home.length)) throw new Error('Path penyimpanan dialihkan.');
  if (platform.kind === 'fake') {
    await platform.fs.trash(path);
    return;
  }
  const result = await platform.proc.run('/bin/rm', ['-f', '--', canonical]);
  if (result.code !== 0) throw new Error('Salinan file percakapan gagal dihapus.');
}

/** One workspace service per open store. File operations never target project originals. */
export function createWorkspaceFiles(platform: Platform, repo: WorkspaceRepo): WorkspaceFiles {
  const captures = new Map<string, Promise<void>>();
  let cleanup: Promise<number> | null = null;

  async function list(conversationId: string, home: string): Promise<ArtifactVersionListing[]> {
    const records = await repo.listArtifactVersions(conversationId);
    const projects = new Map<string, ProjectRecord | null>();
    const result: ArtifactVersionListing[] = [];
    for (const row of records) {
      let projectRoot = '';
      if (row.projectId) {
        if (!projects.has(row.projectId)) projects.set(row.projectId, await repo.getProject(row.projectId));
        projectRoot = normalizePath(projects.get(row.projectId)?.path, home);
        if (!projectRoot.startsWith('/')) continue;
      }
      const path = projectRoot ? normalizePath(`${projectRoot}/${row.path}`) : row.path;
      if (projectRoot && !isInsidePath(projectRoot, path)) continue;
      if (getDeliveryKind(path) === row.kind) result.push({ ...row, path, projectRoot });
    }
    return result;
  }

  async function capture(conversation: WorkspaceConversation): Promise<void> {
    const { id, projectId } = conversation;
    const project = projectId ? await repo.getProject(projectId) : null;
    const root = normalizePath(project?.path, await platform.fs.home());
    const { home, cwd, items } = await collectConversationArtifacts(platform, conversation, { projectRoot: root });
    const latest = new Map<string, ArtifactVersionRow>((await repo.listArtifactVersions(id)).map(row => [row.key, row]));
    for (const item of items) {
      const underProject = root.startsWith('/') && isInsidePath(root, item.path) && !managedPath(home, item.path);
      const path = underProject ? item.path.slice(root.length + 1) : item.path;
      const key = JSON.stringify([underProject ? projectId : null, path]);
      const previous = latest.get(key);
      let snapshot: ArtifactSnapshot | null = null;
      let recorded = false;
      try {
        if (managedPath(home, item.path) && await platform.fs.exists(item.path)) {
          await checkedArtifactPath(platform, item.path, { home }, { file: true });
          await repo.addConversationFile(id, item.path);
        }
        snapshot = await snapshotArtifactVersion(platform, {
          conversationId: id, filePath: item.path, version: (previous?.version ?? 0) + 1, cwd, home,
          projectRoot: root, previousDigest: previous?.digest ?? undefined,
          // Uploads live in their own unique folder and are never rewritten by an agent.
          copyBinary: !isInsidePath(`${home}/${UPLOADS_DIR}`, item.path),
        });
        if (!snapshot) continue;
        const version = await repo.addArtifactVersion({
          conversationId: id, key, path, projectId: underProject ? projectId ?? null : null, kind: item.kind,
          snapshotPath: snapshot.snapshotPath, digest: snapshot.digest ?? 'reference',
        });
        recorded = version !== null;
      } catch { /* Files may disappear between discovery and the turn ending. */ }
      finally {
        if (snapshot?.snapshotPath && !recorded) await removeManagedFile(platform, home, snapshot.snapshotPath).catch(() => {});
      }
    }
  }

  async function registerConversationCopies(conversationId: string): Promise<void> {
    const home = normalizePath(await platform.fs.home());
    const uploads = `${home}/${UPLOADS_DIR}/`;
    for (const message of await repo.listMessages(conversationId)) {
      if (message.role !== 'user') continue;
      for (const line of (message.text ?? '').split(/\r?\n/)) {
        if (!line.startsWith('Lampiran: ' + uploads)) continue;
        const path = line.slice('Lampiran: '.length);
        if (!/^[0-9a-f-]{36}\/[A-Za-z0-9._ -]+$/i.test(path.slice(uploads.length)) || !managedPath(home, path)) continue;
        if (await platform.fs.exists(path)) await repo.addConversationFile(conversationId, path);
      }
    }
    const root = `${home}/${SNAPSHOT_DIR}/${safeArtifactName(conversationId)}`;
    if (!await platform.fs.exists(root) || await realPath(platform, root) !== (await realPath(platform, home)) + root.slice(home.length)) return;
    async function visit(folder: string): Promise<void> {
      for (const entry of await platform.fs.list(folder)) {
        if (entry.isSymbolicLink || !entry.name || /[/\\\r\n\0]/.test(entry.name) || ['.', '..'].includes(entry.name)) continue;
        const path = `${folder}/${entry.name}`;
        if (entry.isDirectory) await visit(path);
        else if (entry.isFile) await repo.addConversationFile(conversationId, path);
      }
    }
    await visit(root);
  }

  async function cleanPending(): Promise<number> {
    const pending = await repo.listWorkspaceCleanup();
    if (!pending.length) return 0;
    const home = normalizePath(await platform.fs.home());
    let remaining = 0;
    for (const { path } of pending) {
      try {
        if (!await repo.isWorkspaceCleanupPending(path)) continue;
        await removeManagedFile(platform, home, path);
        await repo.finishWorkspaceCleanup(path);
      } catch { remaining++; }
    }
    return remaining;
  }

  function retryCleanup(): Promise<number> {
    cleanup ??= cleanPending().finally(() => { cleanup = null; });
    return cleanup;
  }

  return {
    list,
    capture(conversation) {
      const id = conversation.id;
      const work = (captures.get(id) ?? Promise.resolve()).catch(() => {}).then(async () => {
        await capture(conversation);
        if (await pruneApprovedVersions(repo, id)) await retryCleanup();
      });
      captures.set(id, work);
      return work.finally(() => { if (captures.get(id) === work) captures.delete(id); });
    },
    async beforeDelete(conversationId) {
      await captures.get(conversationId)?.catch(() => {});
      await registerConversationCopies(conversationId);
    },
    retryCleanup,
  };
}
