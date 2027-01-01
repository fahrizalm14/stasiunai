// Short model context for sessions running inside a conversation worktree.

export interface WorktreeContextWorktree {
  path?: string;
  repo?: string;
  base?: string;
}

export interface WorktreeContextMember {
  name?: string;
  path?: string;
  repo?: string;
  base?: string;
  sourceBranch?: string | null;
}

export interface WorktreeContextInput {
  worktree?: WorktreeContextWorktree | null;
  members?: readonly WorktreeContextMember[] | null;
  setupCommand?: string | null;
}

function clean(value: unknown, max = 300): string {
  return String(value ?? '').replace(/[\r\n]+/g, ' ').trim().slice(0, max);
}

/** Build the context note prepended once to a new agent session started in a worktree or worktree group. */
export function buildWorktreeContext({ worktree, members, setupCommand }: WorktreeContextInput = {}): string {
  const validMembers = (members ?? [])
    .map(item => ({
      name: clean(item.name, 120),
      path: clean(item.path),
      repo: clean(item.repo),
      base: clean(item.base),
      sourceBranch: clean(item.sourceBranch, 120),
    }))
    .filter(item => item.path && item.repo);

  if (validMembers.length > 1) {
    const lines = [
      'Konteks kelompok worktree:',
      '- Edit file proyek hanya di path worktree berikut (jangan ubah folder asal):',
    ];
    for (const item of validMembers) {
      const label = item.name || item.repo.split('/').filter(Boolean).pop() || 'repo';
      const basePart = item.base ? `basis ${item.base.slice(0, 7)}` : '';
      const branchPart = item.sourceBranch ? `branch ${item.sourceBranch}` : '';
      const detail = [branchPart, basePart].filter(Boolean).join(', ');
      lines.push(`  - ${label}: ${item.path} (asal ${item.repo}${detail ? `, ${detail}` : ''})`);
    }
    const command = clean(setupCommand);
    if (command) {
      lines.push(`- Setup proyek utama (\`${command}\`).`);
    }
    return lines.join('\n');
  }

  const single = validMembers[0] ?? worktree;
  const path = clean(single?.path);
  const repo = clean(single?.repo);
  const base = clean(single?.base);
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
