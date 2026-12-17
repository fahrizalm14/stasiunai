// Short model context for sessions running inside a conversation worktree.

/** @param {unknown} value @param {number} [max] */
function clean(value, max = 300) {
  return String(value ?? '').replace(/[\r\n]+/g, ' ').trim().slice(0, max);
}

/**
 * Build the context note prepended once to a new agent session started in a worktree.
 * @param {{worktree?: {path?: string, repo?: string, base?: string} | null, setupCommand?: string | null}} input
 * @returns {string}
 */
export function buildWorktreeContext({ worktree, setupCommand } = {}) {
  const path = clean(worktree?.path);
  const repo = clean(worktree?.repo);
  const base = clean(worktree?.base);
  if (!path || !repo) return '';
  const lines = [
    'Konteks worktree:',
    `- Sesi ini berjalan di worktree Git sementara: ${path}.`,
    `- Worktree dibuat dari repo ${repo}${base ? ` pada commit dasar ${base.slice(0, 7)}` : ''}.`,
    `- Jangan ubah folder asal ${repo}; lakukan semua perubahan di folder worktree ini.`,
  ];
  const command = clean(setupCommand);
  if (command) {
    lines.push(`- Dependensi di worktree disiapkan lewat langkah setup proyek (\`${command}\`).`);
  }
  return lines.join('\n');
}
