// Sandbox proxy for MCP app views. The outer frame has its own opaque origin and policy; it only relays
// JSON-RPC between the host page and the nested view, and never sees the app's bridge or DOM.
import type { AppCsp } from '../../core/mcp/apps.js';
import type { Platform } from '../../platform/contract.js';
import { putTauriPreview, removeTauriPreview } from '../../platform/tauri.js';

export const PROXY_READY = 'ui/notifications/sandbox-proxy-ready';
export const RESOURCE_READY = 'ui/notifications/sandbox-resource-ready';
export const SANDBOX = 'allow-scripts allow-forms';

/** Same policy as `app_policy` in src-tauri/src/preview.rs, for hosts that load the proxy as srcdoc. */
export function appPolicy({ connect, resource }: AppCsp): string {
  const extra = resource.length ? ' ' + resource.join(' ') : '';
  return [
    "default-src 'none'", `script-src 'unsafe-inline'${extra}`, `style-src 'unsafe-inline'${extra}`,
    `img-src data: blob:${extra}`, `font-src data:${extra}`, `media-src data: blob:${extra}`,
    `connect-src ${connect.join(' ') || "'none'"}`, "frame-src 'none'", "object-src 'none'", "worker-src 'none'",
    "base-uri 'none'", "form-action 'none'",
  ].join('; ');
}

// Runs inside the proxy frame. The view can never send or receive the reserved `sandbox-` notifications.
const SCRIPT = `(() => {
  const host = parent, target = HOST_ORIGIN;
  let view = null;
  const reserved = m => typeof m.method === 'string' && m.method.startsWith('ui/notifications/sandbox-');
  addEventListener('message', event => {
    const m = event.data;
    if (!m || typeof m !== 'object' || m.jsonrpc !== '2.0') return;
    if (event.source === host && (target === '*' || event.origin === target)) {
      if (m.method === '${RESOURCE_READY}' && !view) {
        view = document.createElement('iframe');
        view.setAttribute('sandbox', '${SANDBOX}');
        view.referrerPolicy = 'no-referrer';
        view.srcdoc = String(m.params.html);
        document.body.append(view);
      } else if (view && !reserved(m)) view.contentWindow.postMessage(m, '*');
    } else if (view && event.source === view.contentWindow && !reserved(m)) host.postMessage(m, target);
  });
  host.postMessage({ jsonrpc: '2.0', method: '${PROXY_READY}', params: {} }, target);
})();`;

export function proxyDocument(hostOrigin: string, csp: AppCsp | null): string {
  const target = JSON.stringify(/^[a-z]+:\/\/[^\s"'<>]+$/i.test(hostOrigin) ? hostOrigin : '*');
  // Policies are built from validated origins only, so they are safe inside the attribute.
  const meta = csp ? `<meta http-equiv="Content-Security-Policy" content="${appPolicy(csp)}">` : '';
  return `<!doctype html><html><head><meta charset="utf-8">${meta}<style>html,body,iframe{margin:0;border:0;width:100%;height:100%;display:block;overflow:hidden;background:transparent}</style></head><body><script>${SCRIPT.replace('HOST_ORIGIN', () => target)}</script></body></html>`;
}

export interface ProxyFrame { frame: HTMLIFrameElement; load: () => Promise<void>; release: () => void }

/** Create the outer frame. Nothing is loaded until `load`, so listeners are in place first. */
export function createProxyFrame(platform: Platform, title: string, csp: AppCsp): ProxyFrame {
  const frame = document.createElement('iframe');
  frame.className = 'mcp-app-frame';
  frame.setAttribute('sandbox', SANDBOX);
  frame.setAttribute('title', title);
  frame.referrerPolicy = 'no-referrer';
  let url: string | null = null;
  let released = false;
  const remove = () => { if (url) void removeTauriPreview(url).catch(() => {}); url = null; };
  return {
    frame,
    async load() {
      if (platform.kind !== 'tauri') {
        frame.srcdoc = proxyDocument(location.origin, csp);
        return;
      }
      // Scripts in srcdoc inherit the app policy in Tauri, so the loopback server sends the proxy instead.
      url = await putTauriPreview(proxyDocument(location.origin, null), csp);
      if (released) return remove();
      frame.src = url;
    },
    release() { released = true; remove(); },
  };
}
