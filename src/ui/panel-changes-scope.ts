import { t } from '../core/i18n/index.js';
// Scopes of the Changes panel: the whole working folder, the files one chat changed, one of its turns,
// or everything since the chat's first commit. Chat scopes come from the step records of the messages.

import { changedFiles, type FileChange } from './step-summary.js';
import type { ChatMessage } from './state.js';
import type { GitStatusEntry } from '../core/git.js';

export type ChangeScope = 'folder' | 'chat' | 'turn' | 'branch';

export const SCOPES: { id: ChangeScope; label: string; note: string }[] = [
  { id: 'folder', get label() { return t('changes.scope.folder'); }, get note() { return t('changes.scope.folder.note'); } },
  { id: 'chat', get label() { return t('changes.scope.chat'); }, get note() { return t('changes.scope.chat.note'); } },
  { id: 'turn', get label() { return t('changes.scope.turn'); }, get note() { return t('changes.scope.turn.note'); } },
  { id: 'branch', get label() { return t('changes.scope.branch'); }, get note() { return t('changes.scope.branch.note'); } },
];

export interface TurnChanges {
  id: string;
  number: number;
  files: FileChange[];
}

/**
 * Assistant turns that changed files, newest first.
 */
export function turnsWithChanges(messages: ChatMessage[] | null | undefined): TurnChanges[] {
  const turns: TurnChanges[] = [];
  let number = 0;
  for (const message of messages ?? []) {
    if (message.role !== 'assistant') continue;
    number += 1;
    const files = changedFiles(message.steps ?? []);
    if (files.length) turns.push({ id: message.id, number, files });
  }
  return turns.reverse();
}

/**
 * Absolute or tool-given paths the scope covers. Empty for the folder and branch scopes.
 */
export function scopePaths(scope: ChangeScope, messages: ChatMessage[] | null | undefined, turnId: string): Set<string> {
  if (scope === 'chat') {
    const steps = (messages ?? []).flatMap(message => (message.role === 'assistant' ? message.steps ?? [] : []));
    return new Set(changedFiles(steps).map(file => file.path));
  }
  if (scope === 'turn') {
    const turns = turnsWithChanges(messages);
    const turn = turns.find(item => item.id === turnId) ?? turns[0];
    return new Set((turn?.files ?? []).map(file => file.path));
  }
  return new Set();
}

/**
 * Files a chat scope can list. With the chat's base commit, that is every file changed since the commit, committed
 * or not, plus untracked files from the folder status (a commit comparison leaves those out). Without a base,
 * the folder status is the only record, so only uncommitted files show.
 */
export function changesSince(status: GitStatusEntry[], sinceBase: GitStatusEntry[] | null): GitStatusEntry[] {
  if (!sinceBase) return status;
  const listed = new Set(sinceBase.map(file => file.path));
  return [...sinceBase, ...status.filter(file => file.kind === 'untracked' && !listed.has(file.path))];
}

/**
 * Whether one git status entry belongs to the scope. `git.status()` returns paths relative to the chat folder
 * (it already strips `prefix`, the folder's place inside the repo), so an absolute step path is compared with
 * `root/prefix/path`, and a relative step path is compared with the entry path as is.
 */
export function inScope(
  entry: { path: string; origPath?: string },
  repo: { repo?: boolean; root?: string; prefix?: string },
  paths: Set<string>,
): boolean {
  const root = (repo.root ?? '').replace(/\/$/, '');
  const folder = repo.prefix ?? '';
  const names = entry.origPath ? [entry.path, entry.origPath] : [entry.path];
  for (const name of names) {
    if (root && paths.has(`${root}/${folder}${name}`)) return true;
    if (paths.has(name)) return true;
  }
  return false;
}
