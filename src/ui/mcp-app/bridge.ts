// Host side of the MCP Apps protocol for one view. It has no access to the page: everything the view may do
// goes through the injected handlers, and each message is validated before it is used.
import { isRecord, type Loose } from '../../core/untrusted.js';
import { PROXY_READY, RESOURCE_READY } from './proxy.js';

export const APPS_PROTOCOL = '2026-01-26';
export type DisplayMode = 'inline' | 'fullscreen';
export const DISPLAY_MODES: DisplayMode[] = ['inline', 'fullscreen'];

const MESSAGE_LIMIT = 1024 * 1024;
const MAX_PENDING = 16;

/** An error whose text may be shown to the view. */
export class ViewError extends Error {}

export interface AppBridgeOptions {
  /** The outer frame's window; messages from any other window are ignored. */
  source: () => Window | null;
  html: string;
  tool: Loose;
  args: Loose;
  /** Null while the call has not finished. */
  result: Loose | null;
  context: () => Loose;
  callTool: (name: string, args: Loose) => Promise<Loose>;
  readResource: (uri: string) => Promise<Loose>;
  openLink: (url: string) => Promise<void>;
  requestMode: (mode: DisplayMode) => DisplayMode;
  /** The modes the view declared; not called when it declared none. */
  onModes?: (modes: DisplayMode[]) => void;
  onSize: (height: number) => void;
  onReady: () => void;
  onFail: (message: string) => void;
  startTimeout?: number;
}

export interface AppBridge {
  /** Send what differs from the last context the view received. */
  setContext: (context: Loose) => void;
  /** Ask the view to finish, then stop listening. */
  close: () => Promise<void>;
}

export function createAppBridge(opts: AppBridgeOptions): AppBridge {
  let phase: 'proxy' | 'loading' | 'initialized' | 'ready' | 'closed' = 'proxy';
  let pending = 0;
  let nextId = 0;
  let modes = DISPLAY_MODES;
  /** Last value of each context field the view has, as JSON. */
  const known = new Map<string, string | undefined>();
  const replies = new Map<string, () => void>();
  const timer = setTimeout(() => fail('Tampilan aplikasi tidak merespons.'), opts.startTimeout ?? 15_000);

  function post(message: Loose) {
    // The proxy has an opaque origin, so only '*' can address it; the exact window limits the receiver.
    opts.source()?.postMessage({ jsonrpc: '2.0', ...message }, '*');
  }
  function fail(message: string) {
    if (phase === 'closed') return;
    stop();
    opts.onFail(message);
  }
  function stop() {
    phase = 'closed';
    clearTimeout(timer);
    window.removeEventListener('message', receive);
    for (const done of replies.values()) done();
    replies.clear();
  }

  function changed(context: Loose): Loose {
    const changes: Loose = {};
    for (const [key, value] of Object.entries(context)) {
      const json = JSON.stringify(value);
      if (known.get(key) === json) continue;
      known.set(key, json);
      changes[key] = value;
    }
    return changes;
  }
  function setContext(context: Loose) {
    // Before the view is ready nothing may be sent; the handshake sends the difference afterwards.
    if (phase !== 'ready') return;
    const changes = changed(context);
    if (Object.keys(changes).length) post({ method: 'ui/notifications/host-context-changed', params: changes });
  }

  async function answer(method: string, params: Loose): Promise<Loose> {
    if (method === 'ping') return {};
    if (method === 'ui/initialize') {
      if (phase !== 'loading') throw new ViewError('Tampilan sudah dimulai.');
      phase = 'initialized';
      const declared = isRecord(params.appCapabilities) ? params.appCapabilities.availableDisplayModes : undefined;
      if (Array.isArray(declared)) {
        modes = DISPLAY_MODES.filter(mode => declared.includes(mode));
        opts.onModes?.(modes);
      }
      return {
        protocolVersion: APPS_PROTOCOL,
        hostInfo: { name: 'StasiunAI', version: '1' },
        hostCapabilities: { openLinks: {}, serverTools: {}, serverResources: {}, logging: {} },
        hostContext: { toolInfo: { tool: opts.tool }, availableDisplayModes: DISPLAY_MODES, platform: 'desktop', ...changed(opts.context()) },
      };
    }
    if (phase !== 'ready') throw new ViewError('Tampilan belum siap.');
    switch (method) {
      case 'tools/call': {
        if (typeof params.name !== 'string' || (params.arguments !== undefined && !isRecord(params.arguments))) throw new ViewError('Panggilan alat tidak valid.');
        return opts.callTool(params.name, isRecord(params.arguments) ? params.arguments : {});
      }
      case 'resources/read':
        if (typeof params.uri !== 'string' || params.uri.length > 2048) throw new ViewError('Alamat sumber tidak valid.');
        return opts.readResource(params.uri);
      case 'ui/open-link': {
        if (typeof params.url !== 'string' || !/^https?:\/\//i.test(params.url) || !URL.canParse(params.url)) throw new ViewError('Tautan tidak didukung.');
        await opts.openLink(new URL(params.url).href);
        return {};
      }
      case 'ui/request-display-mode': {
        // `pip`, unknown modes and modes the view did not declare keep the current mode; the reply always states the real one.
        const wanted = modes.find(mode => mode === params.mode);
        return { mode: wanted ? opts.requestMode(wanted) : opts.context().displayMode };
      }
      default: throw new MethodError();
    }
  }

  async function request(id: string | number, method: string, params: Loose) {
    if (pending >= MAX_PENDING) return post({ id, error: { code: -32000, message: 'Terlalu banyak permintaan.' } });
    pending++;
    try {
      const result = await answer(method, params);
      if (phase !== 'closed') post({ id, result });
    } catch (error) {
      if (phase === 'closed') return;
      if (error instanceof MethodError) post({ id, error: { code: -32601, message: 'Method not found' } });
      else post({ id, error: { code: -32000, message: error instanceof Error ? error.message : 'Permintaan gagal.' } });
    } finally { pending--; }
  }

  function notification(method: string, params: Loose) {
    if (method === PROXY_READY && phase === 'proxy') {
      phase = 'loading';
      post({ method: RESOURCE_READY, params: { html: opts.html } });
    } else if (method === 'ui/notifications/initialized' && phase === 'initialized') {
      phase = 'ready';
      clearTimeout(timer);
      post({ method: 'ui/notifications/tool-input', params: { arguments: opts.args } });
      if (opts.result) post({ method: 'ui/notifications/tool-result', params: opts.result });
      setContext(opts.context());
      opts.onReady();
    } else if (method === 'ui/notifications/size-changed' && phase === 'ready') {
      if (typeof params.height === 'number' && Number.isFinite(params.height) && params.height >= 0) opts.onSize(params.height);
    }
  }

  function receive(event: MessageEvent) {
    const source = opts.source();
    if (!source || event.source !== source || event.origin !== 'null') return;
    const message: unknown = event.data;
    if (!isRecord(message) || message.jsonrpc !== '2.0') return;
    let size = Infinity;
    try { size = JSON.stringify(message).length; } catch { /* Not JSON, so not a protocol message. */ }
    if (size > MESSAGE_LIMIT) return;
    const { id, method } = message;
    const params = isRecord(message.params) ? message.params : {};
    if (typeof method === 'string') {
      if (id === undefined) notification(method, params);
      else if (typeof id === 'string' || typeof id === 'number') void request(id, method, params);
    } else if (typeof id === 'string') {
      replies.get(id)?.();
    }
  }
  window.addEventListener('message', receive);

  return {
    setContext,
    async close() {
      if (phase === 'closed') return;
      if (phase === 'ready') {
        const id = `host-${++nextId}`;
        const done = new Promise<void>(resolve => { replies.set(id, resolve); setTimeout(resolve, 500); });
        post({ id, method: 'ui/resource-teardown', params: { reason: 'closed' } });
        await done;
      }
      stop();
    },
  };
}

class MethodError extends Error {}
