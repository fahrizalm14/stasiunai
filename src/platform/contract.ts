// Platform contract: the only boundary between StasiunAI core/UI and the host.
// Implementations: desktop.js (installed artifact app), node.js (tests + dev bridge
// server side), bridge.js (browser dev client talking to dev/bridge.js), fake.js (UI dev).
// Shapes follow the artifact desktop API (docs/reference/desktop-api.md) so desktop.js
// stays a thin pass-through.

/**
 * @typedef {Object} ProcessHandle
 * @property {Promise<number|null>} pid
 * @property {(event: 'stdout'|'stderr', listener: (chunk: string) => void) => void} onOutput
 * @property {(listener: (code: number|null, signal: string|null) => void) => void} onExit
 * @property {(listener: (error: Error) => void) => void} onError
 * @property {(data: string) => Promise<void>} write   Write to stdin.
 * @property {() => Promise<void>} end                 Close stdin.
 * @property {(signal?: 'SIGTERM'|'SIGKILL'|'SIGINT'|'SIGHUP') => Promise<void>} kill
 */

/**
 * @typedef {Object} ExecResult
 * @property {string} stdout
 * @property {string} stderr
 * @property {number|null} code
 * @property {string|null} signal
 * @property {boolean} truncated
 */

/**
 * @typedef {Object} DirEntry
 * @property {string} name
 * @property {boolean} isFile
 * @property {boolean} isDirectory
 * @property {boolean} isSymbolicLink
 */

/**
 * @typedef {Object} PtyHandle
 * @property {(listener: (data: string) => void) => void} onData
 * @property {(listener: (exit: {exitCode: number}) => void) => void} onExit
 * @property {(data: string) => Promise<void>} write
 * @property {(cols: number, rows: number) => Promise<void>} resize
 * @property {() => Promise<void>} kill
 */

/**
 * @typedef {Object} Platform
 * @property {'desktop'|'node'|'bridge'|'fake'} kind
 * @property {() => Promise<'granted'|'prompt'|'denied'|'unavailable'>} accessState
 *   State of the permission needed to run agents and touch files ("full-access" on desktop).
 * @property {() => Promise<'granted'|'prompt'|'denied'|'unavailable'>} requestAccess
 *   Ask for that permission. Call only from a user action (click).
 * @property {Object} proc
 * @property {(cmd: string, args: string[], opts?: {cwd?: string, env?: Record<string,string>}) => ProcessHandle} proc.spawn
 *   Never through a shell. cmd is an absolute path.
 * @property {(cmd: string, args: string[], opts?: {cwd?: string, env?: Record<string,string>, input?: string, timeout?: number}) => Promise<ExecResult>} proc.run
 *   Run to completion, collect output.
 * @property {Object} fs
 * @property {(path: string) => Promise<string>} fs.readText
 * @property {(path: string, data: string) => Promise<void>} fs.writeText
 * @property {(path: string, data: string) => Promise<void>} fs.appendText
 * @property {(path: string) => Promise<DirEntry[]>} fs.list
 * @property {(path: string) => Promise<boolean>} fs.exists
 * @property {(path: string) => Promise<void>} fs.mkdirp
 * @property {(path: string) => Promise<void>} fs.trash       Move to Trash (never hard delete user files).
 * @property {(from: string, to: string) => Promise<void>} fs.rename
 * @property {() => Promise<string>} fs.home                   Absolute home folder.
 * @property {Object} pty
 * @property {(opts?: {cwd?: string, cols?: number, rows?: number}) => PtyHandle} pty.spawn
 * @property {Object} app
 * @property {(text: string) => Promise<void>} app.notify       Best effort; may be a no-op.
 * @property {(text: string) => Promise<void>} app.setBadge     Best effort; may be a no-op.
 * @property {(path: string) => Promise<void>} app.openPath     Open a document in its app.
 */

export {};
