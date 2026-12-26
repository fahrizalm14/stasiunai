import type { ExecResult, Platform, RunOptions } from '../../src/platform/contract.js';

/** Answer for one git command. Missing fields use the defaults (empty output, exit code 0). */
export interface GitAnswer {
  stdout?: string;
  stderr?: string;
  code?: number;
}

export interface EditorPlatformOptions {
  git?: (cwd: string | undefined, args: string[]) => GitAnswer | undefined;
}

export interface FakeEditorPlatform {
  platform: Platform;
  files: Map<string, string>;
  dirs: Set<string>;
  trashed: string[];
}

/**
 * Builds a full `Platform` from a partial one. Members a test does not use throw a clear error
 * when called, so a missing stub fails the test instead of failing with an undefined call.
 */
export function makePartialPlatform(parts: Partial<Platform> = {}): Platform {
  const unsupported = (name: string): never => {
    throw new Error(`Fake platform: ${name} is not implemented for this test`);
  };
  return {
    kind: 'fake',
    accessState: async () => unsupported('accessState'),
    requestAccess: async () => unsupported('requestAccess'),
    proc: {
      spawn: () => unsupported('proc.spawn'),
      run: async () => unsupported('proc.run'),
    },
    fs: {
      readText: async () => unsupported('fs.readText'),
      writeText: async () => unsupported('fs.writeText'),
      appendText: async () => unsupported('fs.appendText'),
      list: async () => unsupported('fs.list'),
      exists: async () => unsupported('fs.exists'),
      mkdirp: async () => unsupported('fs.mkdirp'),
      trash: async () => unsupported('fs.trash'),
      rename: async () => unsupported('fs.rename'),
      home: async () => unsupported('fs.home'),
    },
    pty: {
      spawn: () => unsupported('pty.spawn'),
    },
    app: {
      notify: async () => unsupported('app.notify'),
      setBadge: async () => unsupported('app.setBadge'),
      openPath: async () => unsupported('app.openPath'),
    },
    ...parts,
  };
}

/**
 * In-memory platform for Code Editor tests. `options.git(cwd, args)` may answer git commands for a folder.
 */
export function makeFakeEditorPlatform(
  initialFiles: Record<string, string> = {},
  initialDirs: string[] = [],
  options: EditorPlatformOptions = {},
): FakeEditorPlatform {
  const files = new Map<string, string>(Object.entries(initialFiles));
  const dirs = new Set<string>(['/proj', ...initialDirs]);
  const trashed: string[] = [];

  const ensureParentDirs = (path: string) => {
    const parts = path.split('/').filter(Boolean);
    let acc = '';
    for (let i = 0; i < parts.length - 1; i += 1) {
      acc += `/${parts[i]}`;
      dirs.add(acc);
    }
  };
  for (const path of files.keys()) ensureParentDirs(path);

  const platform = makePartialPlatform({
    proc: {
      spawn: () => { throw new Error('Fake platform: proc.spawn is not implemented for this test'); },
      async run(_command: string, args: string[], runOptions: RunOptions = {}): Promise<ExecResult> {
        const answer = options.git?.(runOptions.cwd, args);
        return { stdout: '', stderr: '', code: 0, signal: null, truncated: false, ...answer };
      },
    },
    fs: {
      readText: async (path: string) => {
        if (!files.has(path)) throw new Error(`ENOENT: ${path}`);
        return files.get(path) ?? '';
      },
      writeText: async (path: string, data: string) => {
        ensureParentDirs(path);
        files.set(path, String(data));
      },
      appendText: async () => { throw new Error('Fake platform: fs.appendText is not implemented for this test'); },
      exists: async (path: string) => files.has(path) || dirs.has(path),
      home: async () => '/Users/dev',
      mkdirp: async (path: string) => {
        dirs.add(path);
        ensureParentDirs(path);
      },
      rename: async (from: string, to: string) => {
        if (files.has(from)) {
          files.set(to, files.get(from) ?? '');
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
      trash: async (path: string) => {
        trashed.push(path);
        files.delete(path);
        dirs.delete(path);
        for (const k of [...files.keys()]) {
          if (k.startsWith(`${path}/`)) files.delete(k);
        }
      },
      list: async (dir: string) => {
        const prefix = dir === '/' ? '/' : `${dir}/`;
        const seen = new Map<string, { name: string; isDirectory: boolean; isFile: boolean; isSymbolicLink: boolean }>();
        for (const d of dirs) {
          if (!d.startsWith(prefix)) continue;
          const rest = d.slice(prefix.length);
          if (!rest) continue;
          const name = rest.split('/')[0] ?? rest;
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
    app: {
      notify: async () => { throw new Error('Fake platform: app.notify is not implemented for this test'); },
      setBadge: async () => { throw new Error('Fake platform: app.setBadge is not implemented for this test'); },
      openPath: async () => {},
    },
  });
  return { platform, files, dirs, trashed };
}
