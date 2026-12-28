// Which projects are Git repositories, cached so a workspace snapshot never waits for Git.
export interface RemoteProjectGitDeps {
  /** Null for a folder without a Git commit. */
  inspect: (path: string) => Promise<{ label: string } | null>;
  /** Called when a known answer changed, so phones receive it. */
  onChange: () => void;
  now?: () => number;
}

const TTL_MS = 5 * 60_000;

export function createRemoteProjectGit({ inspect, onChange, now = Date.now }: RemoteProjectGitDeps) {
  const known = new Map<string, { label: string | null; checkedAt: number }>();
  let refreshing = false;

  async function look(path: string): Promise<boolean> {
    let label: string | null = null;
    try {
      label = (await inspect(path))?.label ?? null;
    } catch {
      // A folder Git cannot read offers no worktree.
    }
    const changed = (known.get(path)?.label ?? null) !== label;
    known.set(path, { label, checkedAt: now() });
    return changed;
  }

  return {
    label: (path: string): string | null => known.get(path)?.label ?? null,
    /** Look again right before a worktree is created. */
    async check(path: string): Promise<boolean> {
      await look(path);
      return known.get(path)?.label != null;
    },
    /** Look up new and outdated folders one at a time. */
    async refresh(paths: string[]): Promise<void> {
      if (refreshing) return;
      const due = paths.filter(path => {
        const entry = known.get(path);
        return !entry || now() - entry.checkedAt >= TTL_MS;
      });
      if (!due.length) return;
      refreshing = true;
      let changed = false;
      try {
        for (const path of due) changed = await look(path) || changed;
      } finally {
        refreshing = false;
      }
      if (changed) onChange();
    },
  };
}
