import type { Platform } from '../platform/contract.js';
import type { PrunableVersion } from './store/artifact-retention.js';
import { diskUsage } from './storage-usage.js';

/** Newest versions kept per artifact; the first version is always kept as well. */
export const KEEP_VERSIONS = 20;
const APPROVAL_SETTING = 'artifactRetentionApproved';

export interface RetentionRepo {
  getSetting(key: string, fallback?: unknown): Promise<unknown>;
  setSetting(key: string, value: unknown): Promise<void>;
  listPrunableVersions(keep: number): Promise<PrunableVersion[]>;
  pruneArtifactVersions(keep: number, conversationId?: string | null): Promise<number>;
}

export interface CleanupPreview {
  versions: number;
  files: number;
  /** null when the size could not be measured. */
  bytes: number | null;
}

export async function previewCleanup(platform: Platform, repo: RetentionRepo): Promise<CleanupPreview> {
  const rows = await repo.listPrunableVersions(KEEP_VERSIONS);
  const paths = [...new Set(rows.flatMap(row => row.removablePath ? [row.removablePath] : []))];
  return { versions: rows.length, files: paths.length, bytes: await diskUsage(platform, paths) };
}

/** The user approved the cleanup: remember it, so later versions are limited without asking again. */
export async function approveCleanup(repo: RetentionRepo): Promise<number> {
  await repo.setSetting(APPROVAL_SETTING, true);
  return repo.pruneArtifactVersions(KEEP_VERSIONS);
}

/** Limit one chat's artifacts, only after the user approved the first cleanup. */
export async function pruneApprovedVersions(repo: Partial<RetentionRepo>, conversationId: string): Promise<number> {
  if (!repo.getSetting || !repo.pruneArtifactVersions) return 0;
  try {
    if (await repo.getSetting(APPROVAL_SETTING, false) !== true) return 0;
    return await repo.pruneArtifactVersions(KEEP_VERSIONS, conversationId);
  } catch {
    return 0; // Retention is housekeeping; it must not fail a capture.
  }
}
