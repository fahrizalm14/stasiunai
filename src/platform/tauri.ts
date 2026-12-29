import type { AgentBrowserApi, AgentBrowserPlatform, AgentPageAnswer } from './agent-browser.js';
import type { Relay } from './relay-sessions.js';
import type { BrowserApi, BrowserArea, BrowserEvent, BrowserPageState, ExecResult, OutputChannel, Platform, ProcessHandle, PtyHandle, RunOptions, SpawnOptions } from './contract.js';

type Channel<T> = { onmessage: (message: T) => void };
interface TauriApi {
  core: {
    invoke<T>(command: string, args?: Record<string, unknown> | Uint8Array<ArrayBuffer>, options?: { headers: Record<string, string> }): Promise<T>;
    Channel: new <T>() => Channel<T>;
  };
}

function api() {
  return (window as Window & { __TAURI__?: TauriApi }).__TAURI__;
}

export function isTauri() {
  // Also asked by UI code whose tests run without a page address.
  return typeof location !== 'undefined' && location.protocol === 'tauri:' && location.hostname === 'localhost' && Boolean(api()?.core);
}

function call<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  return api()!.core.invoke<T>(command, args).catch((error: unknown) => {
    const native = error as { code?: string; message?: string } | null;
    throw Object.assign(new Error(native?.message ?? String(error)), { code: native?.code });
  });
}

type Exit = [code: number | null, signal: string | null];
type ProcessEvent = { event: OutputChannel; data: string }
  | { event: 'truncated' }
  | { event: 'exit'; code: number | null; signal: string | null };

function stream<T>() {
  const listeners: ((event: T) => void)[] = [];
  const pending: T[] = [];
  return {
    emit(event: T) {
      if (!listeners.length) pending.push(event);
      for (const listener of listeners) listener(event);
    },
    listen(listener: (event: T) => void) {
      listeners.push(listener);
      for (const event of pending.splice(0)) listener(event);
    },
  };
}

function completion<T>() {
  const listeners: ((value: T) => void)[] = [];
  let result: { value: T } | undefined;
  return {
    done(value: T) {
      result = { value };
      for (const listener of listeners.splice(0)) listener(value);
    },
    listen(listener: (value: T) => void) {
      const completed = result;
      if (completed) queueMicrotask(() => listener(completed.value));
      else listeners.push(listener);
    },
  };
}

/** Run native calls one at a time: the host handles concurrent commands in any order. */
function queue() {
  let last: Promise<unknown> = Promise.resolve();
  return (run: () => Promise<void>) => {
    const result = last.then(run);
    last = result.catch(() => {});
    return result;
  };
}

function spawn(cmd: string, args: string[], opts: SpawnOptions & Pick<RunOptions, 'timeout'> = {}) {
  if (!cmd.startsWith('/')) throw Object.assign(new Error('Path perintah harus absolut.'), { code: 'EINVAL' });

  const output = { stdout: stream<string>(), stderr: stream<string>() };
  const exit = completion<Exit>();
  const error = completion<Error>();
  let stopped = false;
  let truncated = false;
  const onEvent = new (api()!.core.Channel)<ProcessEvent>();
  onEvent.onmessage = message => {
    switch (message.event) {
      case 'exit':
        stopped = true;
        exit.done([message.code, message.signal]);
        break;
      case 'truncated':
        truncated = true;
        break;
      default:
        output[message.event].emit(message.data);
    }
  };
  let failed: Error | undefined;
  const started = call<{ id: number; pid: number }>('proc_spawn', {
    cmd, args, cwd: opts.cwd, env: opts.env, timeout: opts.timeout, onEvent,
  }).catch(reason => {
    failed = reason;
    error.done(reason);
    exit.done([null, null]);
    return null;
  });

  async function control(command: string, args?: Record<string, unknown>) {
    const info = await started;
    if (command === 'proc_write' && failed) throw failed;
    if (info && (!stopped || command === 'proc_write')) await call(command, { id: info.id, ...args });
  }

  // Kill stays outside the queue so it can stop a process that no longer reads its input.
  const input = queue();
  const handle: ProcessHandle = {
    pid: started.then(info => info?.pid ?? null),
    onOutput: (event, listener) => output[event].listen(listener),
    onExit: listener => exit.listen(values => listener(...values)),
    onError: error.listen,
    write: data => input(() => control('proc_write', { data })),
    end: () => input(() => control('proc_end')),
    kill: (signal = 'SIGTERM') => control('proc_kill', { signal }),
  };
  return Object.assign(handle, { wasTruncated: () => truncated });
}

async function run(cmd: string, args: string[], opts: RunOptions = {}): Promise<ExecResult> {
  const handle = spawn(cmd, args, opts);
  const output = { stdout: [] as string[], stderr: [] as string[] };
  return new Promise((resolve, reject) => {
    for (const event of ['stdout', 'stderr'] as const) {
      handle.onOutput(event, chunk => output[event].push(chunk));
    }
    handle.onError(reject);
    handle.onExit((code, signal) => resolve({
      stdout: output.stdout.join(''), stderr: output.stderr.join(''), code, signal, truncated: handle.wasTruncated(),
    }));
    void (async () => {
      try {
        if (opts.input != null) await handle.write(opts.input);
      } catch (error) {
        if ((error as { code?: string }).code !== 'EPIPE') {
          reject(error);
          await handle.kill('SIGKILL').catch(() => {});
        }
      } finally {
        await handle.end().catch(reject);
      }
    })();
  });
}

const spawnPty: Platform['pty']['spawn'] = (opts = {}) => {
  const data = stream<string>();
  const exit = completion<{ exitCode: number }>();
  const onEvent = new (api()!.core.Channel)<{ event: 'data'; data: string } | { event: 'exit'; code: number }>();
  onEvent.onmessage = event => {
    if (event.event === 'data') data.emit(event.data);
    else exit.done({ exitCode: event.code });
  };
  const started = call<number>('pty_spawn', { ...opts, onEvent });
  void started.catch(() => exit.done({ exitCode: 1 }));
  async function control(command: string, args?: Record<string, unknown>) {
    await call(command, { id: await started, ...args });
  }
  const input = queue();
  return {
    onData: data.listen,
    onExit: exit.listen,
    write: data => input(() => control('pty_write', { data })),
    resize: (cols, rows) => control('pty_resize', { cols, rows }),
    kill: () => control('pty_kill'),
  } satisfies PtyHandle;
};

export function listenForNotificationClicks(callback: (id: unknown) => void) {
  const onClick = new (api()!.core.Channel)<unknown>();
  onClick.onmessage = callback;
  return call<void>('notification_listen', { onClick });
}

export function createTauriPlatform(): AgentBrowserPlatform {
  const granted = async () => 'granted' as const;
  const app: Omit<Platform['app'], 'notify'> & {
    notify: (text: string) => Promise<boolean>;
    notifyChat: (text: string, conversationId: string) => Promise<boolean>;
  } = {
    notify: text => call<boolean>('app_notify', { text }),
    notifyChat: (text, conversationId) => call<boolean>('app_notify', { text, conversationId }),
    setBadge: text => call('app_set_badge', { text }),
    openPath: path => call('app_open_path', { path }),
  };
  return {
    kind: 'tauri',
    accessState: granted,
    requestAccess: granted,
    proc: { spawn, run },
    pty: { spawn: spawnPty },
    fs: {
      readText: path => call('fs_read_text', { path }),
      writeText: (path, data) => call('fs_write_text', { path, data }),
      appendText: (path, data) => call('fs_append_text', { path, data }),
      list: path => call('fs_list', { path }),
      exists: path => call('fs_exists', { path }),
      mkdirp: path => call('fs_mkdirp', { path }),
      trash: path => call('fs_trash', { path }),
      rename: (from, to) => call('fs_rename', { from, to }),
      home: () => call('fs_home'),
    },
    // The contract's notify resolves to nothing; callers that check delivery read the boolean result.
    app: app as unknown as Platform['app'],
    browser: createBrowserApi(),
    agentBrowser: createAgentBrowserApi(),
  };
}

function createAgentBrowserApi(): AgentBrowserApi {
  return {
    allow: (id, origins) => call<void>('browser_agent_allow', { id, origins }),
    blocked: id => call<string | null>('browser_agent_blocked', { id }),
    action: (id, action) => call<AgentPageAnswer>('browser_agent_action', { id, action }),
    read: id => call<AgentPageAnswer>('browser_agent_read', { id }),
    console: (id, byAgent) => call<AgentPageAnswer>('browser_agent_console', { id, byAgent }),
    network: id => call<AgentPageAnswer>('browser_agent_network', { id }),
    screenshot: (id, byAgent = true) => call<AgentPageAnswer>('browser_agent_screenshot', { id, byAgent }),
    pickStart: id => call<AgentPageAnswer>('browser_agent_pick_start', { id }),
    pickPoll: id => call<AgentPageAnswer>('browser_agent_pick_poll', { id }),
    pickCancel: id => call<AgentPageAnswer>('browser_agent_pick_cancel', { id }),
  };
}

/** `access` selects the MCP app policy with those https origins; the native side validates them again. */
export function putTauriPreview(html: string, access?: { connect: string[], resource: string[] }) {
  return call<string>('preview_put', { html, ...(access ? { access } : {}) });
}

export function removeTauriPreview(url: string) {
  return call<void>('preview_remove', { url });
}

export type { BrowserArea };

/** Native WKWebView pool of the Browser tab (src-tauri/src/browser.rs); drawn above the page. */
export function createBrowserApi(): BrowserApi {
  return {
    listen(onEvent) {
      const onEventChannel = new (api()!.core.Channel)<BrowserEvent>();
      onEventChannel.onmessage = onEvent;
      return call<void>('browser_listen', { onEvent: onEventChannel });
    },
    navigate: (id, url) => call<void>('browser_navigate', { id, url }),
    place: (id, frame) => call<void>('browser_place', { id, frame }),
    back: id => call<void>('browser_back', { id }),
    forward: id => call<void>('browser_forward', { id }),
    reload: id => call<void>('browser_reload', { id }),
    stop: id => call<void>('browser_stop', { id }),
    find: (id, query, opts) => call<boolean>('browser_find', {
      id,
      query,
      backwards: opts?.backwards,
      caseSensitive: opts?.caseSensitive,
    }),
    close: id => call<void>('browser_close', { id }),
    state: id => call<BrowserPageState>('browser_state', { id }),
    clearData: () => call<void>('browser_clear_data'),
    openExternal: url => call<void>('browser_open_external', { url }),
  };
}

type TauriLinkHandler = (href: string, opts: { external: boolean }) => boolean;
let tauriLinkHandler: TauriLinkHandler | null = null;

/** Let the app route local server links into the Browser panel. */
export function setTauriLinkHandler(handler: TauriLinkHandler | null) {
  tauriLinkHandler = handler;
}

/** Web links never replace the app; ⌘-click/Ctrl-click always opens the system browser. */
export function keepTauriLinksOutside() {
  document.addEventListener('click', event => {
    const link = event.composedPath().find((node): node is HTMLAnchorElement => node instanceof HTMLAnchorElement);
    if (event.defaultPrevented || !link || !/^https?:/i.test(link.href)) return;
    event.preventDefault();
    const external = event.metaKey || event.ctrlKey;
    if (!external && tauriLinkHandler?.(link.href, { external })) return;
    window.open(link.href, '_blank');
  });
}

/** Channel between the visible page and the hidden session page (src-tauri/src/relay.rs). */
export function createTauriRelay(): Relay {
  return {
    listen(onMessages) {
      const onMessage = new (api()!.core.Channel)<string[]>();
      onMessage.onmessage = onMessages;
      return call('relay_listen', { onMessage });
    },
    send: messages => call('relay_send', { messages }),
  };
}

/** Held by the native process, so it outlives a page reload. */
export function lockTauriData() {
  return call<boolean>('app_lock_data');
}

export interface QuitGuard {
  title: string;
  message: string;
  quit: string;
  cancel: string;
}

/** Text of the dialog shown before quitting; null quits without asking. */
export function setTauriQuitGuard(guard: QuitGuard | null) {
  return call<void>('app_set_quit_guard', { guard });
}

/** A run that did not end normally; `crashed` only when a panic was recorded during it. */
export interface PreviousExit {
  startedAt: string;
  crashed: boolean;
}

/** Answered once per start of the native app, so a reload does not repeat it. */
export function getTauriPreviousExit() {
  return call<PreviousExit | null>('app_previous_exit');
}

/** Resolve the absolute path of the running StasiunAI native binary for LaunchAgent registration. */
export function getTauriExecutablePath() {
  return call<string>('remote_get_executable_path');
}

/** Control whether closing the main window hides it (keep host alive) or quits. */
export function setTauriKeepAliveOnClose(keepAlive: boolean) {
  return call<void>('remote_set_keep_alive', { keepAlive });
}

/** Prevent the Mac from idle-sleeping while any agent is working. */
export function setTauriPreventSleep(active: boolean) {
  return call<void>('remote_set_prevent_sleep', { active });
}

/** Install or remove the macOS LaunchAgent plist for starting StasiunAI at login. */
export function setTauriLaunchAgent(enabled: boolean, label: string, plistXml: string | null) {
  return call<boolean>('remote_set_launch_agent', { enabled, label, plistXml });
}

/** Check whether the LaunchAgent plist is currently installed. */
export function getTauriLaunchAgentStatus(label: string) {
  return call<boolean>('remote_get_launch_agent_status', { label });
}

export interface TauriRemoteChallenge {
  id: string;
  hostId: string;
  hostName: string;
  hostUrl: string;
  expiresAt: number;
  qrPayload: string;
  pairingUrl: string;
}

export interface TauriRemoteDevice {
  id: string;
  name: string;
  pairedAt: number;
  lastSeenAt: number;
  connected: boolean;
  locked: boolean;
  failedAttempts: number;
  revoked: boolean;
  revokedAt?: number;
}

export interface TauriRemoteState {
  settings: {
    enabled: boolean;
    launchAtLogin: boolean;
    keepAliveOnClose: boolean;
    hostName: string;
    hostId: string;
    funnelUrl: string | null;
    used: boolean;
    lastReadyAt: number | null;
  };
  hasPin: boolean;
  activeDevices: number;
  devices: TauriRemoteDevice[];
  serverRunning: boolean;
  port: number;
}

export interface TauriRemoteEvent {
  kind: 'command' | 'state';
  data?: {
    deviceId: string;
    command: {
      id?: string;
      type: 'send_message' | 'stop_turn' | 'approve' | 'deny' | 'update_settings' | 'open_conversation'
    | 'new_chat' | 'set_model' | 'queue_action' | 'set_permission' | 'refresh_quota' | 'retry_message'
    | 'rename_chat' | 'pin_chat' | 'archive_chat' | 'open_artifact' | 'browser_snapshot';
      payload?: Record<string, unknown>;
    };
  };
}

/** Subscribe to state updates and remote commands from the single Rust Remote gateway. */
export function listenTauriRemote(onEvent: (event: TauriRemoteEvent) => void) {
  const channel = new (api()!.core.Channel)<TauriRemoteEvent>();
  channel.onmessage = onEvent;
  return call<void>('remote_listen', { onEvent: channel });
}

export function getTauriRemoteState() {
  return call<TauriRemoteState>('remote_get_state');
}

export function setTauriRemoteEnabled(enabled: boolean) {
  return call<TauriRemoteState>('remote_set_enabled', { enabled });
}

export function updateTauriRemoteSettings(patch: {
  hostName?: string;
  launchAtLogin?: boolean;
  keepAliveOnClose?: boolean;
  funnelUrl?: string | null;
}) {
  return call<TauriRemoteState>('remote_update_settings', {
    ...(patch.hostName !== undefined ? { hostName: patch.hostName } : {}),
    ...(patch.launchAtLogin !== undefined ? { launchAtLogin: patch.launchAtLogin } : {}),
    ...(patch.keepAliveOnClose !== undefined ? { keepAliveOnClose: patch.keepAliveOnClose } : {}),
    ...(patch.funnelUrl !== undefined ? { funnelUrl: patch.funnelUrl } : {}),
  });
}

export function setTauriRemotePin(pin: string) {
  return call<void>('remote_set_pin', { pin });
}

export function createTauriRemoteChallenge(hostUrl?: string | null) {
  return call<TauriRemoteChallenge>('remote_create_challenge', { hostUrl: hostUrl ?? null });
}

export function getTauriRemotePendingPairing() {
  return call<Array<{ challengeId: string; deviceName: string; expiresAt: number }>>('remote_get_pending_pairing');
}

export function approveTauriRemotePairing(challengeId: string) {
  return call<TauriRemoteDevice>('remote_approve_pairing', { challengeId });
}

export function rejectTauriRemotePairing(challengeId: string) {
  return call<boolean>('remote_reject_pairing', { challengeId });
}

export function listTauriRemoteDevices() {
  return call<TauriRemoteDevice[]>('remote_list_devices');
}

export function disconnectTauriRemoteDevice(deviceId: string) {
  return call<boolean>('remote_disconnect_device', { deviceId });
}

export function disconnectAllTauriRemoteDevices() {
  return call<number>('remote_disconnect_all');
}

export function revokeTauriRemoteDevice(deviceId: string) {
  return call<boolean>('remote_revoke_device', { deviceId });
}

export function removeTauriRemoteDevice(deviceId: string) {
  return call<boolean>('remote_remove_device', { deviceId });
}

export function unlockTauriRemoteDevice(deviceId: string) {
  return call<boolean>('remote_unlock_device', { deviceId });
}

export function publishTauriRemoteWorkspace(snapshot: unknown) {
  return call<void>('remote_publish_workspace', { snapshot });
}

export function publishTauriRemoteConversation(conversationId: string, snapshot: unknown) {
  return call<void>('remote_publish_conversation', { conversationId, snapshot });
}

export function publishTauriRemoteEvent(event: unknown) {
  return call<void>('remote_publish_event', { event });
}

export function ackTauriRemoteCommand(commandId: string, ok: boolean, message?: string, deviceId?: string) {
  return call<void>('remote_ack_command', { commandId, ok, ...(message ? { message } : {}), ...(deviceId ? { deviceId } : {}) });
}


export function putTauriRemoteFile(deviceId: string, fileId: string, bytes: Uint8Array<ArrayBuffer>) {
  return api()!.core.invoke<void>('remote_put_file', bytes, {
    headers: { 'x-stasiun-device-id': deviceId, 'x-stasiun-file-id': fileId },
  });
}

export async function takeTauriRemoteUpload(deviceId: string, fileId: string): Promise<ArrayBuffer> {
  const data = await call<ArrayBuffer | number[]>('remote_take_upload', { deviceId, fileId });
  return data instanceof ArrayBuffer ? data : Uint8Array.from(data).buffer;
}
