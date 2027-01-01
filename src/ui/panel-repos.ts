// Keeps the Changes, Git Graph and Terminal tabs pointed at the right folder of the open chat.

import { normalizeWorkFolder } from '../core/background-work.js';
import { suggestBranchName } from '../core/worktree-return.js';
import type { Platform } from '../platform/contract.js';
import { createRepoGroups } from './panel-repo-groups.js';
import { createRepoPicker } from './panel-repo-picker.js';
import { initialTarget, repoTargetsFor, type RepoTarget } from './repo-targets.js';
import type { Conversation, Project } from './state.js';

export type RecordPullRequest = (url: string, title: string, originPath?: string) => Promise<void>;

export interface PanelReposOptions {
  host: HTMLElement;
  getPlatform: () => Platform | null;
  isVisible: () => boolean;
  checkoutUsers?: (path: string) => readonly string[];
  recorderFor: (conv: Conversation | null) => RecordPullRequest | undefined;
  onTotal: (count: number) => void;
  /** The user picked another repo for Changes and Git Graph. */
  onSelect: () => void;
  onRepoChanged: () => void;
  onTerminal: (path: string) => void;
}

const REFRESH_DELAY_MS = 50;

export function createPanelRepos(options: PanelReposOptions) {
  let conv: Conversation | null = null;
  let targets: RepoTarget[] = [];
  let active: RepoTarget | null = null;
  let key = '';
  let timer: ReturnType<typeof setTimeout> | undefined;

  const groups = createRepoGroups({
    host: options.host,
    getPlatform: options.getPlatform,
    users: path => options.checkoutUsers?.(path) ?? [],
    onSelect: target => select(target),
    onRepoChanged: options.onRepoChanged,
    onTotal: options.onTotal,
    suggestedBranch: () => suggestBranchName(conv?.title),
    capturePullRequestOrigin: () => options.recorderFor(conv),
  });
  const graphPicker = createRepoPicker({ host: options.host, label: 'Repo Git Graph', onSelect: target => select(target) });
  const terminalPicker = createRepoPicker({
    host: options.host, label: 'Folder terminal', onSelect: target => options.onTerminal(target.path),
  });

  const multiple = () => targets.length > 1;

  function select(target: RepoTarget) {
    if (target.id === active?.id) return;
    active = target;
    groups.select(target);
    graphPicker.setTargets(targets, target);
    options.onSelect();
  }

  return {
    header: groups.el,
    graphPicker: graphPicker.el,
    terminalPicker: terminalPicker.el,
    multiple,
    targets: (): readonly RepoTarget[] => targets,
    /** The repo Changes and Git Graph work on; null when the chat has one folder. */
    active: () => (multiple() ? active : null),
    showTerminal: (path: string) => terminalPicker.showPath(path),
    /** Returns true when the folders differ from what the tabs currently show. */
    setConversation(next: Conversation | null, project: Project | null, cwd: string): boolean {
      const switched = next !== conv;
      conv = next;
      const found = next && !next.remote
        ? repoTargetsFor(next, project).map(target => ({ ...target, path: normalizeWorkFolder(target.path) || target.path }))
        : [];
      const nextKey = JSON.stringify(found);
      if (!switched && nextKey === key) return false;
      key = nextKey;
      targets = found;
      active = (switched ? null : found.find(target => target.id === active?.id)) ?? initialTarget(found, cwd);
      groups.setTargets(found, active);
      graphPicker.setTargets(found, active);
      terminalPicker.setTargets(found, initialTarget(found, cwd));
      return true;
    },
    /** Show the repo that holds a file, before Changes opens it. */
    selectForPath(path: string) {
      const owner = targets.filter(target => path.startsWith(`${target.path}/`)).sort((a, b) => b.path.length - a.path.length)[0];
      if (owner && multiple()) select(owner);
    },
    /** Reload the repo list shortly after Changes reloads; repeated calls collapse into one. */
    refreshSoon() {
      clearTimeout(timer);
      if (!multiple() || !options.isVisible()) return;
      timer = setTimeout(() => void groups.refresh(), REFRESH_DELAY_MS);
    },
  };
}
