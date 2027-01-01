import { SNAPSHOT_DIR } from '../core/artifact-paths.js';
import { safeArtifactName } from '../core/artifact-kinds.js';
import type { Conversation } from './state.js';

export function freeChatFolder(home: string, id: string): string {
  return `${home}/${SNAPSHOT_DIR}/${safeArtifactName(id)}/output`;
}

export function isFreeChat(conv: Conversation): boolean {
  if (!conv.freeChatId || conv.projectId || conv.worktree) return false;
  return conv.cwd.endsWith(freeChatFolder('', conv.freeChatId));
}
