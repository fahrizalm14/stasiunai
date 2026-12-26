import { t } from '../core/i18n/index.js';
// Scopes of the Changes panel: the whole working folder, the files one chat changed, one of its turns,
// or everything since the chat's first commit. Chat scopes come from the step records of the messages.

import { changedFiles } from './step-summary.js';

/** @typedef {'folder' | 'chat' | 'turn' | 'branch'} ChangeScope */

export const SCOPES = /** @type {{id: ChangeScope, label: string, note: string}[]} */ ([
  { id: 'folder', get label() { return t('changes.scope.folder'); }, get note() { return t('changes.scope.folder.note'); } },
  { id: 'chat', get label() { return t('changes.scope.chat'); }, get note() { return t('changes.scope.chat.note'); } },
  { id: 'turn', get label() { return t('changes.scope.turn'); }, get note() { return t('changes.scope.turn.note'); } },
  { id: 'branch', get label() { return t('changes.scope.branch'); }, get note() { return t('changes.scope.branch.note'); } },
]);

/**
 * Assistant turns that changed files, newest first.
 * @param {import('./state.js').ChatMessage[]} messages
 * @returns {{id: string, number: number, files: import('./step-summary.js').FileChange[]}[]}
 */
export function turnsWithChanges(messages) {
  const turns = [];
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
 * @param {ChangeScope} scope @param {import('./state.js').ChatMessage[]} messages @param {string} turnId
 * @returns {Set<string>}
 */
export function scopePaths(scope, messages, turnId) {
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
 * @param {import('../core/git.js').GitStatusEntry[]} status
 * @param {import('../core/git.js').GitStatusEntry[] | null} sinceBase
 * @returns {import('../core/git.js').GitStatusEntry[]}
 */
export function changesSince(status, sinceBase) {
  if (!sinceBase) return status;
  const listed = new Set(sinceBase.map(file => file.path));
  return [...sinceBase, ...status.filter(file => file.kind === 'untracked' && !listed.has(file.path))];
}

/**
 * Whether one git status entry belongs to the scope. `git.status()` returns paths relative to the chat folder
 * (it already strips `prefix`, the folder's place inside the repo), so an absolute step path is compared with
 * `root/prefix/path`, and a relative step path is compared with the entry path as is.
 * @param {{path: string, origPath?: string}} entry
 * @param {{repo?: boolean, root?: string, prefix?: string}} repo
 * @param {Set<string>} paths
 */
export function inScope(entry, repo, paths) {
  const root = (repo.root ?? '').replace(/\/$/, '');
  const folder = repo.prefix ?? '';
  const names = entry.origPath ? [entry.path, entry.origPath] : [entry.path];
  for (const name of names) {
    if (root && paths.has(`${root}/${folder}${name}`)) return true;
    if (paths.has(name)) return true;
  }
  return false;
}
