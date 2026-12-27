// Platform contract: the only boundary between StasiunAI core/UI and the host.
// Implementations: desktop.ts (installed artifact app), node.ts (tests + dev bridge
// server side), bridge.ts (browser dev client talking to dev/bridge.ts), fake.ts (UI dev).
// Shapes follow the artifact desktop API (docs/reference/desktop-api.md) so desktop.ts
// stays a thin pass-through.

export type OutputChannel = 'stdout' | 'stderr';
export type KillSignal = 'SIGTERM' | 'SIGKILL' | 'SIGINT' | 'SIGHUP';
export type AccessState = 'granted' | 'prompt' | 'denied' | 'unavailable';

export interface SpawnOptions {
  cwd?: string;
  env?: Record<string, string>;
}

export interface RunOptions extends SpawnOptions {
  input?: string;
  timeout?: number;
}

export interface PtyOptions {
  cwd?: string;
  cols?: number;
  rows?: number;
}

export interface ProcessHandle {
  pid: Promise<number | null>;
  onOutput: (event: OutputChannel, listener: (chunk: string) => void) => void;
  onExit: (listener: (code: number | null, signal: string | null) => void) => void;
  onError: (listener: (error: Error) => void) => void;
  /** Write to stdin. */
  write: (data: string) => Promise<void>;
  /** Close stdin. */
  end: () => Promise<void>;
  kill: (signal?: KillSignal) => Promise<void>;
}

export interface ExecResult {
  stdout: string;
  stderr: string;
  code: number | null;
  signal: string | null;
  truncated: boolean;
}

export interface DirEntry {
  name: string;
  isFile: boolean;
  isDirectory: boolean;
  isSymbolicLink: boolean;
}

export interface PtyHandle {
  onData: (listener: (data: string) => void) => void;
  onExit: (listener: (exit: { exitCode: number }) => void) => void;
  write: (data: string) => Promise<void>;
  resize: (cols: number, rows: number) => Promise<void>;
  kill: () => Promise<void>;
}

export interface BrowserArea {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface BrowserLoadError {
  url: string;
  code: number;
  message: string;
}

export interface BrowserPageState {
  id: string;
  alive: boolean;
  visible: boolean;
  title: string;
  url: string;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  error: BrowserLoadError | null;
  x: number;
  y: number;
  width: number;
  height: number;
}

export type BrowserEvent =
  | { event: 'state'; state: BrowserPageState }
  | { event: 'download-blocked'; id: string; url: string }
  | { event: 'shortcut'; id: string; action: 'escape' | 'find' | 'toggle-panel' | 'reload' }
  | { event: 'evicted'; id: string };

export interface BrowserApi {
  listen: (onEvent: (event: BrowserEvent) => void) => Promise<void>;
  navigate: (id: string, url: string) => Promise<void>;
  place: (id: string, frame: BrowserArea | null) => Promise<void>;
  back: (id: string) => Promise<void>;
  forward: (id: string) => Promise<void>;
  reload: (id: string) => Promise<void>;
  stop: (id: string) => Promise<void>;
  find: (id: string, query: string, opts?: { backwards?: boolean; caseSensitive?: boolean }) => Promise<boolean>;
  close: (id: string) => Promise<void>;
  state: (id: string) => Promise<BrowserPageState>;
  clearData: () => Promise<void>;
  openExternal: (url: string) => Promise<void>;
}

export interface Platform {
  kind: 'desktop' | 'node' | 'bridge' | 'fake' | 'tauri';
  /** State of the permission needed to run agents and touch files ("full-access" on desktop). */
  accessState: () => Promise<AccessState>;
  /** Ask for that permission. Call only from a user action (click). */
  requestAccess: () => Promise<AccessState>;
  proc: {
    /** Never through a shell. cmd is an absolute path. */
    spawn: (cmd: string, args: string[], opts?: SpawnOptions) => ProcessHandle;
    /** Run to completion, collect output. */
    run: (cmd: string, args: string[], opts?: RunOptions) => Promise<ExecResult>;
  };
  fs: {
    readText: (path: string) => Promise<string>;
    writeText: (path: string, data: string) => Promise<void>;
    appendText: (path: string, data: string) => Promise<void>;
    list: (path: string) => Promise<DirEntry[]>;
    exists: (path: string) => Promise<boolean>;
    mkdirp: (path: string) => Promise<void>;
    /** Move to Trash (never hard delete user files). */
    trash: (path: string) => Promise<void>;
    rename: (from: string, to: string) => Promise<void>;
    /** Absolute home folder. */
    home: () => Promise<string>;
  };
  pty: {
    spawn: (opts?: PtyOptions) => PtyHandle;
  };
  app: {
    /** Best effort; may be a no-op. */
    notify: (text: string) => Promise<void>;
    /** Best effort; may be a no-op. */
    setBadge: (text: string) => Promise<void>;
    /** Open a document in its app. */
    openPath: (path: string) => Promise<void>;
  };
  /** Optional native browser surface (provided by the Tauri desktop host). */
  browser?: BrowserApi;
}
