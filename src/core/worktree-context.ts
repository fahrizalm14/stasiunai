// Short model context for sessions running inside a conversation worktree.

export interface WorktreeContextWorktree {
  path?: string;
  repo?: string;
  base?: string;
}

export interface WorktreeContextInput {
  worktree?: WorktreeContextWorktree | null;
  setupCommand?: string | null;
}

function clean(value: unknown, max = 300): string {
  return String(value ?? '').replace(/[\r\n]+/g, ' ').trim().slice(0, max);
}

/** Build the context note prepended once to a new agent session started in a worktree. */
export function buildWorktreeContext({ worktree, setupCommand }: WorktreeContextInput = {}): string {
  const path = clean(worktree?.path);
  const repo = clean(worktree?.repo);
  const base = clean(worktree?.base);
  if (!path || !repo) return '';
  const lines = [
    'Konteks worktree:',
    `- Edit file proyek hanya di ${path}.`,
    `- Jangan ubah folder asal ${repo}${base ? ` (basis ${base.slice(0, 7)})` : ''}.`,
  ];
  const command = clean(setupCommand);
  if (command) {
    lines.push(`- Setup proyek (\`${command}\`).`);
  }
  return lines.join('\n');
}
