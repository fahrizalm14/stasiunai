// Type-check the whole project, then require strict mode in the folders already migrated to TypeScript.
// Strict errors elsewhere are ignored until their folder is migrated and added to STRICT_PATHS.
import { existsSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(import.meta.dir, '..');

/** Migrated folders (ending in '/') and files. */
export const STRICT_PATHS = [
  'src/platform/',
  'src/core/store/',
  'src/core/memory/',
  'src/core/cli-sessions/',
  'src/core/side-chat/',
  'src/core/i18n/',
  'src/core/agent-steps.ts',
  'src/core/artifact-copies.ts',
  'src/core/artifact-kinds.ts',
  'src/core/artifact-paths.ts',
  'src/core/artifact-reader.ts',
  'src/core/artifacts.ts',
  'src/core/background-work.ts',
  'src/core/browser-url.ts',
  'src/core/builtin-skills.ts',
  'src/core/chat-actions.ts',
  'src/core/chat-extensions.ts',
  'src/core/cli-manager.ts',
  'src/core/cli-skills.ts',
  'src/core/conversations.ts',
  'src/core/extension-migrate.ts',
  'src/core/extensions.ts',
  'src/core/fences.ts',
  'src/core/generated-images.ts',
  'src/core/git-log.ts',
  'src/core/git-marks.ts',
  'src/core/git.ts',
  'src/core/handoff-rules.ts',
  'src/core/handoff.ts',
  'src/core/issues.ts',
  'src/core/limit-switch.ts',
  'src/core/mcp-probe.ts',
  'src/core/permission-block.ts',
  'src/core/plans.ts',
  'src/core/projects.ts',
  'src/core/pull-requests.ts',
  'src/core/questions.ts',
  'src/core/quota-fetch.ts',
  'src/core/quota-parse.ts',
  'src/core/quota-status.ts',
  'src/core/quota.ts',
  'src/core/scoped-files.ts',
  'src/core/session-title.ts',
  'src/core/step-diff.ts',
  'src/core/step-info.ts',
  'src/core/storage-retry.ts',
  'src/core/turn-artifacts.ts',
  'src/core/turn-mcp.ts',
  'src/core/turn-network.ts',
  'src/core/untrusted.ts',
  'src/core/uploaded-images.ts',
  'src/core/usage-ledger.ts',
  'src/core/workspace-editor.ts',
  'src/core/workspace-files.ts',
  'src/core/workspace-paths.ts',
  'src/core/worktree-cleanup.ts',
  'src/core/worktree-context.ts',
  'src/core/worktree-include.ts',
  'src/core/worktree-return.ts',
  'src/core/worktree-setup.ts',
  'src/core/worktree-snapshot.ts',
  'src/core/worktree.ts',
  'src/core/agents/',
  'src/core/types.ts',
  'src/core/documents/',
  'src/ui/agents.ts', 'src/ui/chat-mcp.ts', 'src/ui/chat-network.ts', 'src/ui/clipboard.ts', 'src/ui/debounce.ts',
  'src/ui/demo.ts', 'src/ui/dialog-lifecycle.ts', 'src/ui/expandable-pane.ts', 'src/ui/folder-picker-view.ts',
  'src/ui/icon.ts', 'src/ui/icons.ts', 'src/ui/language-icon-data.ts', 'src/ui/language-icons.ts',
  'src/ui/lazy-script.ts', 'src/ui/markdown.ts', 'src/ui/markdown-blocks.ts', 'src/ui/markdown-enhance.ts',
  'src/ui/markdown-math.ts', 'src/ui/markdown-mermaid.ts', 'src/ui/markdown-renderer.ts',
  'src/ui/markdown-styles.ts', 'src/ui/motion.ts', 'src/ui/panel-language.ts', 'src/ui/popover.ts',
  'src/ui/primitives.ts', 'src/ui/prompt-modal.ts', 'src/ui/spinner.ts', 'src/ui/state.ts', 'src/ui/time.ts',
  'src/ui/turn-outcome.ts', 'src/ui/ui-update.ts',
  'src/ui/documents/',
  'src/ui/artifact-doc.ts',
  'src/ui/artifact-preview.ts',
  'src/ui/artifact-viewer.ts',
  'src/ui/code-editor-manager.ts',
  'src/ui/code-editor-window.ts',
  'src/ui/editor-assets.ts',
  'src/ui/editor-dialogs.ts',
  'src/ui/editor-diff.ts',
  'src/ui/editor-git.ts',
  'src/ui/editor-preview.ts',
  'src/ui/editor-surface.ts',
  'src/ui/editor-tree.ts',
  'src/ui/file-picker.ts',
  'src/ui/file-picker-thumbnails.ts',
  'src/ui/floating-window.ts',
  'src/ui/panel-artifacts.ts',
  // Tahap 3 · UI A: chat dan composer (issue #200).
  'src/ui/answer-files.ts', 'src/ui/attachments.ts', 'src/ui/code-output.ts', 'src/ui/composer.ts',
  'src/ui/composer-add-menu.ts', 'src/ui/composer-attachments.ts', 'src/ui/composer-format.ts', 'src/ui/composer-history.ts',
  'src/ui/composer-shortcuts.ts', 'src/ui/context-meter.ts', 'src/ui/image-lightbox.ts', 'src/ui/internal-task.ts',
  'src/ui/issue-chat.ts', 'src/ui/local-link.ts', 'src/ui/message-images.ts', 'src/ui/message-node.ts',
  'src/ui/message-timeline.ts', 'src/ui/messages.ts', 'src/ui/mode-switch.ts', 'src/ui/model-menu.ts',
  'src/ui/network-permission-form.ts', 'src/ui/persist.ts', 'src/ui/picked-files.ts', 'src/ui/prewarm.ts',
  'src/ui/quota-popover.ts', 'src/ui/reading-hold.ts', 'src/ui/resume-pill.ts', 'src/ui/scroll-chase.ts',
  'src/ui/side-chat.ts', 'src/ui/step-activity.ts', 'src/ui/step-group.ts', 'src/ui/step-summary.ts',
  'src/ui/step-views.ts', 'src/ui/stored-chat.ts', 'src/ui/task-queue.ts', 'src/ui/task-wiring.ts',
  'src/ui/turn-cards.ts', 'src/ui/turn-changes.ts', 'src/ui/turn-dock.ts', 'src/ui/turns.ts',
  'src/ui/user-text.ts', 'src/ui/work-block.ts',
  'src/ui/close-guard.ts', 'src/ui/conv-menu.ts', 'src/ui/delete-chat-dialog.ts', 'src/ui/drawers.ts',
  'src/ui/extension-chat-menu.ts', 'src/ui/extension-library.ts', 'src/ui/extension-location.ts',
  'src/ui/extension-tools.ts', 'src/ui/extensions.ts', 'src/ui/folder-picker.ts', 'src/ui/gate.ts',
  'src/ui/git-graph-layout.ts', 'src/ui/locale.ts', 'src/ui/mac-terminal.ts', 'src/ui/memory-card.ts',
  'src/ui/memory-services.ts', 'src/ui/memory-setting.ts', 'src/ui/panel-browser.ts', 'src/ui/panel-changes.ts',
  'src/ui/panel-changes-scope.ts', 'src/ui/panel-changes-view.ts', 'src/ui/panel-git-graph.ts',
  'src/ui/panel-issues.ts', 'src/ui/panel-launcher.ts', 'src/ui/panel-memory.ts', 'src/ui/panel-navigation.ts',
  'src/ui/panel-plan.ts', 'src/ui/panel-pull-request.ts', 'src/ui/panel-side-chat.ts', 'src/ui/panel-terminal.ts',
  'src/ui/panel-worktree-actions.ts', 'src/ui/projects.ts', 'src/ui/right-panel.ts', 'src/ui/search-modal.ts',
  'src/ui/settings-dialog.ts', 'src/ui/sidebar.ts', 'src/ui/sidebar-drag.ts', 'src/ui/sidebar-lists.ts',
  'src/ui/sidebar-resize.ts', 'src/ui/task-panel.ts', 'src/ui/terminal-assets.ts', 'src/ui/toast.ts',
  'src/ui/worktree-dialog.ts', 'src/ui/worktree-pill.ts', 'src/ui/worktrees.ts',
];

const FILE_ERROR = /^(.+?)\(\d+,\d+\): error TS\d+:/;

/**
 * Split `tsc --pretty false` output into errors inside `paths` and errors without a file, such as a bad config.
 * Indented continuation lines stay with their error.
 * @param {string} output
 * @param {string[]} paths
 */
export function filterStrictErrors(output, paths) {
  /** @type {string[]} */
  const errors = [];
  /** @type {string[]} */
  const fatal = [];
  /** @type {string[] | null} */
  let target = null;
  for (const line of output.split('\n')) {
    if (!line.trim()) continue;
    if (/^\s/.test(line)) {
      if (target) target[target.length - 1] += `\n${line}`;
      continue;
    }
    const file = FILE_ERROR.exec(line)?.[1];
    if (!file) target = fatal;
    else target = paths.some(path => path.endsWith('/') ? file.startsWith(path) : file === path) ? errors : null;
    target?.push(line);
  }
  return { errors, fatal };
}

/** @param {string[]} args */
async function tsc(args) {
  const child = Bun.spawn([process.execPath, 'x', 'tsc', '-p', '.', '--pretty', 'false', ...args], {
    cwd: ROOT, stdout: 'pipe', stderr: 'inherit',
  });
  const [output, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
  return { output: output.trim(), code };
}

async function main() {
  const missing = STRICT_PATHS.filter(path => !existsSync(join(ROOT, path)));
  if (missing.length) {
    console.error(`STRICT_PATHS lists missing paths: ${missing.join(', ')}`);
    return 1;
  }
  const [base, strict] = await Promise.all([tsc([]), tsc(['--strict'])]);
  if (base.code !== 0) {
    console.error(base.output || `tsc failed with exit code ${base.code}.`);
    return 1;
  }
  const { errors, fatal } = filterStrictErrors(strict.output, STRICT_PATHS);
  if (strict.code !== 0 && !strict.output) fatal.push(`tsc --strict failed with exit code ${strict.code}.`);
  if (!errors.length && !fatal.length) return 0;
  console.error([...fatal, ...errors].join('\n'));
  console.error(`\n${errors.length + fatal.length} strict error(s) in migrated paths.`);
  return 1;
}

if (import.meta.main) process.exit(await main());
