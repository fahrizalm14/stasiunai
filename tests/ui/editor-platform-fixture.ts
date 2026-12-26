/**
 * In-memory platform for Code Editor tests. `options.git(cwd, args)` may answer git commands for a folder.
 * @param {Record<string, string>} [initialFiles]
 * @param {string[]} [initialDirs]
 * @param {{ git?: (cwd: string, args: string[]) => { stdout?: string, stderr?: string, code?: number } | undefined }} [options]
 */
export function makeFakeEditorPlatform(initialFiles = {}, initialDirs = [], options = {}) {
  const files = new Map(Object.entries(initialFiles));
  const dirs = new Set(['/proj', ...initialDirs]);
  const trashed = [];

  const ensureParentDirs = path => {
    const parts = path.split('/').filter(Boolean);
    let acc = '';
    for (let i = 0; i < parts.length - 1; i += 1) {
      acc += `/${parts[i]}`;
      dirs.add(acc);
    }
  };
  for (const path of files.keys()) ensureParentDirs(path);

  const platform = {
    kind: 'fake',
    proc: {
      async run(_command, args, runOptions = {}) {
        const answer = options.git?.(runOptions.cwd, args);
        return { stdout: '', stderr: '', code: 0, signal: null, truncated: false, ...answer };
      },
    },
    fs: {
      async home() { return '/Users/dev'; },
      async exists(path) { return files.has(path) || dirs.has(path); },
      async readText(path) {
        if (!files.has(path)) throw new Error(`ENOENT: ${path}`);
        return files.get(path);
      },
      async writeText(path, data) {
        ensureParentDirs(path);
        files.set(path, String(data));
      },
      async mkdirp(path) {
        dirs.add(path);
        ensureParentDirs(path);
      },
      async rename(from, to) {
        if (files.has(from)) {
          files.set(to, files.get(from));
          files.delete(from);
        } else if (dirs.has(from)) {
          dirs.delete(from);
          dirs.add(to);
          for (const [k, v] of [...files.entries()]) {
            if (k.startsWith(`${from}/`)) {
              files.set(`${to}${k.slice(from.length)}`, v);
              files.delete(k);
            }
          }
        }
      },
      async trash(path) {
        trashed.push(path);
        files.delete(path);
        dirs.delete(path);
        for (const k of [...files.keys()]) {
          if (k.startsWith(`${path}/`)) files.delete(k);
        }
      },
      async list(dir) {
        const prefix = dir === '/' ? '/' : `${dir}/`;
        const seen = new Map();
        for (const d of dirs) {
          if (!d.startsWith(prefix)) continue;
          const rest = d.slice(prefix.length);
          if (!rest) continue;
          const name = rest.split('/')[0];
          seen.set(name, { name, isDirectory: true, isFile: false, isSymbolicLink: false });
        }
        for (const f of files.keys()) {
          if (!f.startsWith(prefix)) continue;
          const rest = f.slice(prefix.length);
          if (!rest || rest.includes('/')) continue;
          seen.set(rest, { name: rest, isDirectory: false, isFile: true, isSymbolicLink: false });
        }
        return [...seen.values()];
      },
    },
    app: { async openPath() {} },
  };
  return { platform, files, dirs, trashed };
}
