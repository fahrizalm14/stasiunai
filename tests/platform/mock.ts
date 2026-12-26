import type { ExecResult, Platform, ProcessHandle } from '../../src/platform/contract.js';

export type PartialPlatform = Partial<Omit<Platform, 'proc' | 'fs' | 'pty' | 'app'>> & {
  proc?: Partial<Platform['proc']>;
  fs?: Partial<Platform['fs']>;
  pty?: Partial<Platform['pty']>;
  app?: Partial<Platform['app']>;
};

const unimplemented = (name: string) => (): never => {
  throw new Error(`Unexpected call to mock platform.${name}`);
};

export function mockExecResult(overrides: Partial<ExecResult> = {}): ExecResult {
  return {
    stdout: '',
    stderr: '',
    code: 0,
    signal: null,
    truncated: false,
    ...overrides,
  };
}

export function mockProcessHandle(overrides: Partial<ProcessHandle> = {}): ProcessHandle {
  return {
    pid: Promise.resolve(null),
    onOutput() {},
    onExit() {},
    onError() {},
    async write() {},
    async end() {},
    async kill() {},
    ...overrides,
  };
}

export function must<T>(value: T | null | undefined, label = 'value'): T {
  if (value === null || value === undefined) throw new Error(`Expected ${label} to be present`);
  return value;
}

export function mockPlatform(overrides: PartialPlatform = {}): Platform {
  return {
    kind: overrides.kind ?? 'fake',
    accessState: overrides.accessState ?? (async () => 'granted'),
    requestAccess: overrides.requestAccess ?? (async () => 'granted'),
    proc: {
      spawn: unimplemented('proc.spawn'),
      run: async () => mockExecResult(),
      ...overrides.proc,
    },
    fs: {
      readText: unimplemented('fs.readText'),
      writeText: unimplemented('fs.writeText'),
      appendText: unimplemented('fs.appendText'),
      list: unimplemented('fs.list'),
      exists: unimplemented('fs.exists'),
      mkdirp: unimplemented('fs.mkdirp'),
      trash: unimplemented('fs.trash'),
      rename: unimplemented('fs.rename'),
      home: async () => '/home/stasiunai',
      ...overrides.fs,
    },
    pty: {
      spawn: unimplemented('pty.spawn'),
      ...overrides.pty,
    },
    app: {
      notify: async () => {},
      setBadge: async () => {},
      openPath: async () => {},
      ...overrides.app,
    },
  };
}
