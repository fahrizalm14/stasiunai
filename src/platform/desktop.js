// Thin desktop platform adapter mapping claude.use("desktop") to the Platform contract.
// This is the ONLY file in StasiunAI allowed to call claude.use(...).

import { createProcessQueue, processPriority } from './process-queue.js';

const TIMEOUT_KILL_GRACE_MS = 2000;
const TIMEOUT_EXIT_GRACE_MS = 250;

/** @typedef {import('./contract.js').Platform} Platform */
/** @typedef {import('./contract.js').ProcessHandle} ProcessHandle */
/** @typedef {import('./contract.js').ExecResult} ExecResult */
/** @typedef {import('./contract.js').DirEntry} DirEntry */
/** @typedef {import('./contract.js').PtyHandle} PtyHandle */

/** @type {Promise<any> | null} */
let desktopPromise = null;
let windowConfigured = false;

/**
 * Resolve the Claude artifact desktop capability if available.
 * @returns {Promise<any | null>}
 */
export async function getDesktopHandle() {
  if (typeof window === 'undefined' || typeof /** @type {any} */ (window).claude?.use !== 'function') {
    return null;
  }
  if (!desktopPromise) {
    desktopPromise = Promise.resolve(/** @type {any} */ (window).claude.use('desktop')).catch(() => null);
  }
  return desktopPromise;
}

/**
 * Inspect whether we are running inside an installed desktop app or artifact preview.
 * @returns {Promise<{ desktop: any | null, installed: boolean, installState: 'available'|'installed'|'unavailable' }>}
 */
export async function probeDesktop() {
  const desktop = await getDesktopHandle();
  if (!desktop) {
    return { desktop: null, installed: false, installState: 'unavailable' };
  }
  if (desktop.fs) {
    return { desktop, installed: true, installState: 'installed' };
  }
  /** @type {'available'|'installed'|'unavailable'} */
  let installState = 'unavailable';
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

/**
 * Trigger install flow from a user click.
 * @param {any} desktop
 */
export async function requestInstall(desktop) {
  if (typeof desktop?.install?.request === 'function') {
    return desktop.install.request();
  }
  return null;
}

/**
 * Open the installed desktop app from a user click.
 * @param {any} desktop
 */
export async function openInstalledApp(desktop) {
  if (typeof desktop?.install?.open === 'function') {
    return desktop.install.open();
  }
  return null;
}

/**
 * Set the macOS dock icon. Best effort: hosts without a dock API are ignored.
 * @param {any} desktop
 * @param {string} iconDataUrl PNG data URL
 */
export async function setDockIcon(desktop, iconDataUrl) {
  if (!iconDataUrl || typeof desktop?.app?.dock?.setIcon !== 'function') return;
  try {
    await desktop.app.dock.setIcon(iconDataUrl);
  } catch {
    // Best-effort dock icon.
  }
}

/**
 * Configure desktop window options (once with fixed options), dock icon, and menu.
 * @param {any} desktop
 * @param {string} [iconDataUrl]
 */
export async function initDesktopWindow(desktop, iconDataUrl) {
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

/**
 * Wrap a desktop childProcess handle into the Platform ProcessHandle contract.
 * @param {any} child
 * @returns {ProcessHandle}
 */
function wrapProcess(child) {
  return {
    pid: Promise.resolve(typeof child.pid === 'number' ? child.pid : null),
    onOutput(event, listener) {
      const stream = event === 'stderr' ? child.stderr : child.stdout;
      stream?.on?.('data', (chunk) => {
        listener(typeof chunk === 'string' ? chunk : String(chunk ?? ''));
      });
    },
    onExit(listener) {
      child.on?.('exit', (code, signal) => {
        listener(code ?? null, signal ?? null);
      });
    },
    onError(listener) {
      child.on?.('error', (err) => {
        listener(err instanceof Error ? err : new Error(String(err)));
      });
    },
    async write(data) {
      await child.stdin?.write?.(data);
    },
    async end() {
      await child.stdin?.end?.();
    },
    async kill(signal = 'SIGTERM') {
      await child.kill?.(signal);
    },
  };
}

/**
 * Create a Platform implementation backed by claude.use("desktop").
 * @param {any} [existingDesktop]
 * @returns {Promise<Platform>}
 */
export async function createPlatform(existingDesktop) {
  const desktop = existingDesktop ?? (await getDesktopHandle());
  if (!desktop?.fs) {
    throw new Error('Desktop runtime tidak tersedia di lingkungan ini.');
  }

  const queue = createProcessQueue();

  /** @param {string} cmd @param {string[]} args @param {{cwd?: string, env?: Record<string,string>}} [opts] */
  function rawSpawn(cmd, args, opts = {}) {
    const child = desktop.childProcess.spawn(cmd, args, {
      cwd: opts.cwd,
      env: opts.env,
      shell: false,
    });
    return wrapProcess(child);
  }

  /** @param {string} cmd @param {string[]} args @param {{cwd?: string, env?: Record<string,string>}} [opts] */
  function spawnProc(cmd, args, opts = {}) {
    const release = queue.trackSpawn();
    let handle;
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

  /**
   * Run a command to completion without invoking a shell.
   * @param {string} cmd
   * @param {string[]} args
   * @param {{cwd?: string, env?: Record<string,string>, input?: string, timeout?: number}} [opts]
   * @returns {Promise<ExecResult>}
   */
  function runProc(cmd, args, opts = {}) {
    return new Promise((resolve, reject) => {
      let stdout = '';
      let stderr = '';
      let settled = false;
      /** @type {ReturnType<typeof setTimeout> | null} */
      let timer = null;
      /** @type {ReturnType<typeof setTimeout> | null} */
      let killTimer = null;
      /** @type {ReturnType<typeof setTimeout> | null} */
      let settleTimer = null;
      /** @type {ProcessHandle | null} */
      let handle = null;
      /** @type {(() => void) | null} */
      let releaseSlot = null;

      const clearTimers = () => {
        if (timer) { clearTimeout(timer); timer = null; }
        if (killTimer) { clearTimeout(killTimer); killTimer = null; }
        if (settleTimer) { clearTimeout(settleTimer); settleTimer = null; }
      };

      const finish = (result) => {
        if (settled) return;
        settled = true;
        clearTimers();
        releaseSlot?.();
        releaseSlot = null;
        resolve(result);
      };

      const fail = (err) => {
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

  /** @type {Platform} */
  const platform = {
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
        return (entries || []).map((entry) => ({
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
        /** @type {PtyHandle & { onError: (listener: (error: Error) => void) => void }} */
        return {
          onData(listener) { term.onData?.(listener); },
          onError(listener) { term.onError?.(listener); },
          onExit(listener) { term.onExit?.(listener); },
          async write(data) { await term.write?.(data); },
          async resize(cols, rows) { await term.resize?.(cols, rows); },
          async kill() { await term.kill?.(); },
        };
      },
    },

    // notify returns whether it was shown and two access methods are host extras; the contract lists neither.
    app: /** @type {any} */ ({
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
          if (await /** @type {any} */ (platform.app).notificationAccessState() === 'prompt') {
            await desktop.permissions?.request?.(['notifications']);
          }
          return await /** @type {any} */ (platform.app).notificationAccessState();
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
    }),
  };

  return platform;
}
