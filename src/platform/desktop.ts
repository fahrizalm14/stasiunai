// Thin desktop platform adapter mapping claude.use("desktop") to the Platform contract.
// This is the ONLY file in StasiunAI allowed to call claude.use(...).

import type {
  AccessState, ExecResult, KillSignal, Platform, ProcessHandle, PtyHandle, RunOptions, SpawnOptions,
} from './contract.js';
import { createProcessQueue, processPriority } from './process-queue.js';

const TIMEOUT_KILL_GRACE_MS = 2000;
const TIMEOUT_EXIT_GRACE_MS = 250;

// The artifact host ships no types; its shape is documented in docs/reference/desktop-api.md.
type DesktopHost = any;
type InstallState = 'available' | 'installed' | 'unavailable';

/** Host extras the contract does not list. `notify` resolves to whether it was shown. */
export type DesktopApp = Omit<Platform['app'], 'notify'> & {
  notify: (text: string) => Promise<boolean>;
  notificationAccessState: () => Promise<AccessState>;
  requestNotificationAccess: () => Promise<AccessState>;
};

let desktopPromise: Promise<DesktopHost | null> | null = null;
let windowConfigured = false;

/** Resolve the Claude artifact desktop capability if available. */
export async function getDesktopHandle(): Promise<DesktopHost | null> {
  if (typeof window === 'undefined' || typeof (window as any).claude?.use !== 'function') {
    return null;
  }
  if (!desktopPromise) {
    desktopPromise = Promise.resolve((window as any).claude.use('desktop')).catch(() => null);
  }
  return desktopPromise;
}

/** Inspect whether we are running inside an installed desktop app or artifact preview. */
export async function probeDesktop(): Promise<{
  desktop: DesktopHost | null, installed: boolean, installState: InstallState,
}> {
  const desktop = await getDesktopHandle();
  if (!desktop) {
    return { desktop: null, installed: false, installState: 'unavailable' };
  }
  if (desktop.fs) {
    return { desktop, installed: true, installState: 'installed' };
  }
  let installState: InstallState = 'unavailable';
  try {
    const state = await desktop.install?.state?.();
    if (state === 'available' || state === 'installed') {
      installState = state;
    }
  } catch {
    installState = 'unavailable';
  }
  return { desktop, installed: false, installState };
}

/** Trigger install flow from a user click. */
export async function requestInstall(desktop: DesktopHost) {
  if (typeof desktop?.install?.request === 'function') {
    return desktop.install.request();
  }
  return null;
}

/** Open the installed desktop app from a user click. */
export async function openInstalledApp(desktop: DesktopHost) {
  if (typeof desktop?.install?.open === 'function') {
    return desktop.install.open();
  }
  return null;
}

/**
 * Set the macOS dock icon. Best effort: hosts without a dock API are ignored.
 * @param iconDataUrl PNG data URL
 */
export async function setDockIcon(desktop: DesktopHost, iconDataUrl?: string) {
  if (!iconDataUrl || typeof desktop?.app?.dock?.setIcon !== 'function') return;
  try {
    await desktop.app.dock.setIcon(iconDataUrl);
  } catch {
    // Best-effort dock icon.
  }
}

/** Configure desktop window options (once with fixed options), dock icon, and menu. */
export async function initDesktopWindow(desktop: DesktopHost, iconDataUrl?: string) {
  if (!desktop) return;

  if (!windowConfigured && typeof desktop.window?.setOptions === 'function') {
    windowConfigured = true;
    try {
      await desktop.window.setOptions({
        titleBarStyle: 'hiddenInset',
        // Let CSS drag regions exclude titlebar controls from window dragging.
        // A native full-width drag strip can intercept clicks even on no-drag buttons.
        dragHeight: 0,
        vibrancy: 'under-window',
        width: 1200,
        height: 780,
        minWidth: 900,
        minHeight: 600,
      });
    } catch {
      // Ignore if host rejects or is already configured.
    }
  }

  await setDockIcon(desktop, iconDataUrl);

  if (typeof desktop.Menu?.setApplicationMenu === 'function') {
    const baseMenu = [{ role: 'editMenu' }, { role: 'windowMenu' }];
    try {
      await desktop.Menu.setApplicationMenu([{ role: 'appMenu' }, ...baseMenu]);
    } catch {
      // Hosts may reject some roles; keep the edit menu so Cmd+C/V/X still work.
      try {
        await desktop.Menu.setApplicationMenu(baseMenu);
      } catch {
        // Best-effort application menu.
      }
    }
  }
}

/** Wrap a desktop childProcess handle into the Platform ProcessHandle contract. */
function wrapProcess(child: any): ProcessHandle {
  return {
    pid: Promise.resolve(typeof child.pid === 'number' ? child.pid : null),
    onOutput(event, listener) {
      const stream = event === 'stderr' ? child.stderr : child.stdout;
      stream?.on?.('data', (chunk: unknown) => {
        listener(typeof chunk === 'string' ? chunk : String(chunk ?? ''));
      });
    },
    onExit(listener) {
      child.on?.('exit', (code?: number | null, signal?: string | null) => {
        listener(code ?? null, signal ?? null);
      });
    },
    onError(listener) {
      child.on?.('error', (err: unknown) => {
        listener(err instanceof Error ? err : new Error(String(err)));
      });
    },
    async write(data) {
      await child.stdin?.write?.(data);
    },
    async end() {
      await child.stdin?.end?.();
    },
    async kill(signal: KillSignal = 'SIGTERM') {
      await child.kill?.(signal);
    },
  };
}

/** Create a Platform implementation backed by claude.use("desktop"). */
export async function createPlatform(existingDesktop?: DesktopHost): Promise<Platform> {
  const desktop = existingDesktop ?? (await getDesktopHandle());
  if (!desktop?.fs) {
    throw new Error('Desktop runtime tidak tersedia di lingkungan ini.');
  }

  const queue = createProcessQueue();

  function rawSpawn(cmd: string, args: string[], opts: SpawnOptions = {}) {
    const child = desktop.childProcess.spawn(cmd, args, {
      cwd: opts.cwd,
      env: opts.env,
      shell: false,
    });
    return wrapProcess(child);
  }

  function spawnProc(cmd: string, args: string[], opts: SpawnOptions = {}) {
    const release = queue.trackSpawn();
    let handle: ProcessHandle;
    try {
      handle = rawSpawn(cmd, args, opts);
    } catch (error) {
      release();
      throw error;
    }
    handle.onExit(() => release());
    handle.onError(() => release());
    return handle;
  }

  /** Run a command to completion without invoking a shell. */
  function runProc(cmd: string, args: string[], opts: RunOptions = {}): Promise<ExecResult> {
    return new Promise((resolve, reject) => {
      let stdout = '';
      let stderr = '';
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      let killTimer: ReturnType<typeof setTimeout> | null = null;
      let settleTimer: ReturnType<typeof setTimeout> | null = null;
      let handle: ProcessHandle | null = null;
      let releaseSlot: (() => void) | null = null;

      const clearTimers = () => {
        if (timer) { clearTimeout(timer); timer = null; }
        if (killTimer) { clearTimeout(killTimer); killTimer = null; }
        if (settleTimer) { clearTimeout(settleTimer); settleTimer = null; }
      };

      const finish = (result: ExecResult) => {
        if (settled) return;
        settled = true;
        clearTimers();
        releaseSlot?.();
        releaseSlot = null;
        resolve(result);
      };

      const fail = (err: Error) => {
        if (settled) return;
        settled = true;
        clearTimers();
        releaseSlot?.();
        releaseSlot = null;
        reject(err);
      };

      const priority = processPriority(cmd);
      const task = queue.enqueue(priority, (release) => {
        if (settled) {
          release();
          return;
        }
        releaseSlot = release;
        try {
          handle = rawSpawn(cmd, args, { cwd: opts.cwd, env: opts.env });
        } catch (err) {
          fail(err instanceof Error ? err : new Error(String(err)));
          return;
        }

        handle.onOutput('stdout', (chunk) => { stdout += chunk; });
        handle.onOutput('stderr', (chunk) => { stderr += chunk; });
        handle.onError(fail);
        handle.onExit((code, signal) => {
          finish({ stdout, stderr, code, signal, truncated: false });
        });

        if (typeof opts.input === 'string') {
          handle.write(opts.input)
            .catch(() => {})
            .finally(() => { handle?.end().catch(() => {}); });
        } else {
          handle.end().catch(() => {});
        }
      });

      if (typeof opts.timeout === 'number' && opts.timeout > 0) {
        timer = setTimeout(() => {
          if (settled) return;
          if (!task.isStarted() || !handle) {
            task.cancel();
            finish({ stdout, stderr, code: null, signal: 'SIGKILL', truncated: false });
            return;
          }
          handle.kill('SIGTERM').catch(() => {});
          killTimer = setTimeout(() => {
            if (settled) return;
            handle?.kill('SIGKILL').catch(() => {});
            settleTimer = setTimeout(() => {
              finish({ stdout, stderr, code: null, signal: 'SIGKILL', truncated: false });
            }, TIMEOUT_EXIT_GRACE_MS);
          }, TIMEOUT_KILL_GRACE_MS);
        }, opts.timeout);
      }
    });
  }

  const app: DesktopApp = {
    async notify(text) {
      try {
        const state = await desktop.permissions?.state?.('notifications');
        if (state === 'granted' && desktop.notification?.show) {
          await desktop.notification?.show?.({ body: text });
          return true;
        }
      } catch {
        // Best-effort notifications.
      }
      return false;
    },
    async notificationAccessState() {
      try { return await desktop.permissions?.state?.('notifications') ?? 'unavailable'; }
      catch { return 'unavailable'; }
    },
    async requestNotificationAccess() {
      try {
        if (await app.notificationAccessState() === 'prompt') {
          await desktop.permissions?.request?.(['notifications']);
        }
        return await app.notificationAccessState();
      } catch { return 'unavailable'; }
    },
    async setBadge(text) {
      try {
        await desktop.app?.dock?.setBadge?.(text);
      } catch {
        // Best-effort badge.
      }
    },
    async openPath(path) {
      await desktop.shell?.openPath?.(path);
    },
  };

  const platform: Platform = {
    kind: 'desktop',

    async accessState() {
      try {
        const state = await desktop.permissions?.state?.('full-access');
        if (state === 'granted' || state === 'prompt' || state === 'denied' || state === 'unavailable') {
          return state;
        }
        return 'unavailable';
      } catch {
        return 'unavailable';
      }
    },

    async requestAccess() {
      try {
        const current = await platform.accessState();
        if (current === 'granted') return 'granted';
        if (current === 'denied') {
          await desktop.permissions?.manage?.();
          return await platform.accessState();
        }
        await desktop.permissions?.request?.(['full-access']);
        return await platform.accessState();
      } catch {
        return await platform.accessState();
      }
    },

    proc: {
      spawn: spawnProc,
      run: runProc,
    },

    fs: {
      async readText(path) {
        return String(await desktop.fs.readFile(path, 'utf8'));
      },
      async writeText(path, data) {
        await desktop.fs.writeFile(path, data, 'utf8');
      },
      async appendText(path, data) {
        await desktop.fs.appendFile(path, data, 'utf8');
      },
      async list(path) {
        const entries = await desktop.fs.readdir(path);
        return (entries || []).map((entry: any) => ({
          name: String(entry.name ?? ''),
          isFile: Boolean(entry.isFile),
          isDirectory: Boolean(entry.isDirectory),
          isSymbolicLink: Boolean(entry.isSymbolicLink),
        }));
      },
      async exists(path) {
        return Boolean(await desktop.fs.exists(path));
      },
      async mkdirp(path) {
        await desktop.fs.mkdir(path, { recursive: true });
      },
      async trash(path) {
        await desktop.shell.trashItem(path);
      },
      async rename(from, to) {
        await desktop.fs.rename(from, to);
      },
      async home() {
        return String(await desktop.os.homedir());
      },
    },

    pty: {
      spawn(opts = {}) {
        const term = desktop.pty.spawn(undefined, undefined, {
          cwd: opts.cwd,
          cols: opts.cols,
          rows: opts.rows,
        });
        const handle: PtyHandle & { onError: (listener: (error: Error) => void) => void } = {
          onData(listener) { term.onData?.(listener); },
          onError(listener) { term.onError?.(listener); },
          onExit(listener) { term.onExit?.(listener); },
          async write(data) { await term.write?.(data); },
          async resize(cols, rows) { await term.resize?.(cols, rows); },
          async kill() { await term.kill?.(); },
        };
        return handle;
      },
    },

    // The contract's notify resolves to nothing; callers that know the desktop extras use DesktopApp.
    app: app as unknown as Platform['app'],
  };

  return platform;
}
