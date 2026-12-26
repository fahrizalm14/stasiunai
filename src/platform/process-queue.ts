// Priority-aware concurrency limiter for desktop child processes.
// Keeps normal commands below the host's shared 32-slot ceiling so SQLite retains headroom.

export const MAX_HOST_SLOTS = 32;
export const HIGH_RESERVED_SLOTS = 4;
export const NORMAL_PROC_CAP = 12;

/**
 * Determine whether a command should use the high-priority SQLite lane.
 * @param {string} cmd
 * @returns {'high' | 'normal'}
 */
export function processPriority(cmd) {
  return cmd === '/usr/bin/sqlite3' ? 'high' : 'normal';
}

/**
 * Create a scheduler sharing the host's process slot budget between live spawns and queued runs.
 * @param {{maxHostSlots?: number, highReservedSlots?: number, normalCap?: number}} [opts]
 */
export function createProcessQueue(opts = {}) {
  const maxHostSlots = opts.maxHostSlots ?? MAX_HOST_SLOTS;
  const highReservedSlots = opts.highReservedSlots ?? HIGH_RESERVED_SLOTS;
  const normalCap = opts.normalCap ?? NORMAL_PROC_CAP;

  let activeSpawns = 0;
  let activeHigh = 0;
  let activeNormal = 0;
  /** @type {Array<{priority: 'high'|'normal', cancelled: boolean, start: () => void}>} */
  const highQueue = [];
  /** @type {Array<{priority: 'high'|'normal', cancelled: boolean, start: () => void}>} */
  const normalQueue = [];

  const activeTotal = () => activeSpawns + activeHigh + activeNormal;

  function canStartHigh() {
    return activeTotal() < maxHostSlots;
  }

  function canStartNormal() {
    if (highQueue.length > 0) return false;
    if (activeNormal >= normalCap) return false;
    return activeTotal() + highReservedSlots < maxHostSlots;
  }

  function shiftActive(queue) {
    while (queue.length > 0) {
      const entry = queue.shift();
      if (entry && !entry.cancelled) return entry;
    }
    return null;
  }

  function drain() {
    while (highQueue.length > 0 && canStartHigh()) {
      const entry = shiftActive(highQueue);
      if (!entry) break;
      activeHigh += 1;
      entry.start();
    }
    while (normalQueue.length > 0 && canStartNormal()) {
      const entry = shiftActive(normalQueue);
      if (!entry) break;
      activeNormal += 1;
      entry.start();
    }
  }

  /**
   * Track a live spawned process against the shared host slot budget.
   * Returns an idempotent release function.
   */
  function trackSpawn() {
    activeSpawns += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      activeSpawns = Math.max(0, activeSpawns - 1);
      drain();
    };
  }

  /**
   * Enqueue a runnable process with priority.
   * Returns a handle to cancel while waiting or release once the process finishes/times out.
   * @param {'high' | 'normal'} priority
   * @param {(release: () => void) => void} start
   */
  function enqueue(priority, start) {
    let started = false;
    let released = false;
    const queue = priority === 'high' ? highQueue : normalQueue;

    const release = () => {
      if (released) return;
      released = true;
      if (!started) {
        entry.cancelled = true;
        const idx = queue.indexOf(entry);
        if (idx >= 0) queue.splice(idx, 1);
        drain();
        return;
      }
      if (priority === 'high') activeHigh = Math.max(0, activeHigh - 1);
      else activeNormal = Math.max(0, activeNormal - 1);
      drain();
    };

    const entry = {
      priority,
      cancelled: false,
      start() {
        if (entry.cancelled || released) return;
        started = true;
        start(release);
      },
    };

    queue.push(entry);
    drain();

    return {
      cancel() {
        if (started || released) return false;
        release();
        return true;
      },
      isStarted() {
        return started;
      },
    };
  }

  return {
    trackSpawn,
    enqueue,
    stats() {
      return {
        activeSpawns,
        activeHigh,
        activeNormal,
        activeTotal: activeTotal(),
        queuedHigh: highQueue.length,
        queuedNormal: normalQueue.length,
      };
    },
  };
}
