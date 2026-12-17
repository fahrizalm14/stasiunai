// Scopes of the Changes panel: the whole working folder, the files one chat changed, one of its turns,
// or everything since the chat's first commit. Chat scopes come from the step records of the messages.

import { changedFiles } from './step-summary.js';

/** @typedef {'folder' | 'chat' | 'turn' | 'branch'} ChangeScope */

export const SCOPES = /** @type {{id: ChangeScope, label: string, note: string}[]} */ ([
  { id: 'folder', label: 'Folder kerja', note: 'Semua perubahan di folder kerja.' },
  { id: 'chat', label: 'Dari chat ini', note: 'File yang diubah chat ini. Diff menampilkan kondisi file saat ini.' },
  { id: 'turn', label: 'Per giliran', note: 'File yang diubah pada giliran terpilih. Diff menampilkan kondisi file saat ini.' },
  { id: 'branch', label: 'Sejak commit awal', note: 'Semua perubahan sejak commit awal chat. Hanya dilihat; batalkan dan commit dilakukan di Folder kerja.' },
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
 * Whether one git status entry belongs to the scope. Status paths are relative to the repo root (`git status
 * --porcelain` ignores the working folder), so an absolute step path is compared with `root/path`. Relative step
 * paths are relative to the chat folder, which is `prefix` inside the repo.
 * @param {{path: string, origPath?: string}} entry
 * @param {{root?: string, prefix?: string}} repo
 * @param {Set<string>} paths
 */
export function inScope(entry, repo, paths) {
  const root = (repo.root ?? '').replace(/\/$/, '');
  const folder = repo.prefix ?? '';
  const names = entry.origPath ? [entry.path, entry.origPath] : [entry.path];
  for (const name of names) {
    if (root && paths.has(`${root}/${name}`)) return true;
    if (name.startsWith(folder) && paths.has(name.slice(folder.length))) return true;
  }
  return false;
}
