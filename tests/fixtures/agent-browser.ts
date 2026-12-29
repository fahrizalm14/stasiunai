import type { AgentBrowserApi } from '../../src/platform/agent-browser.js';
import type { BrowserApi, BrowserPageState } from '../../src/platform/contract.js';

const fail = (code: string) => Object.assign(new Error(code), { code });
const isLocal = (url: string) => {
  const host = new URL(url).hostname;
  return host === 'localhost' || host.endsWith('.localhost');
};

/** In-memory stand-in for the native Browser views, with the same access rules as browser_agent.rs. */
export function fakeAgentBrowser() {
  const views = new Map<string, { url: string; title: string }>();
  const granted = new Map<string, string[]>();
  const blocked = new Map<string, string>();
  const redirects = new Map<string, string>();
  const calls: string[] = [];
  const page = {
    read: { text: 'Hello', cut: false, controls: [], links: [], exposedSecret: false } as Record<string, unknown>,
    console: { entries: [], dropped: 0 } as Record<string, unknown>,
    network: { entries: [], dropped: 0 } as Record<string, unknown>,
  };
  const viewportSize = (mode: string) => {
    if (mode === 'phone') return '390x844';
    if (mode === 'tablet') return '768x1024';
    if (mode === 'desktop') return '1280x800';
    return 'ok';
  };
  const permitted = (id: string, url: string) => {
    const origins = granted.get(id);
    return !origins || isLocal(url) || origins.includes(new URL(url).origin);
  };
  const answer = (id: string, value: string, byAgent = true) => {
    const view = views.get(id);
    if (byAgent && !granted.has(id)) throw fail('EPERM');
    if (!view) throw fail('ENOENT');
    if (byAgent && !permitted(id, view.url)) throw fail('EACCES');
    return { url: view.url, value };
  };
  let pickedResult: string | null = null;
  const agentBrowser: AgentBrowserApi = {
    async allow(id, origins) {
      calls.push(`allow:${id}:${origins ? origins.join(',') || 'local' : 'none'}`);
      if (origins) granted.set(id, origins); else granted.delete(id);
    },
    async blocked(id) { const url = blocked.get(id) ?? null; blocked.delete(id); return url; },
    async action(id, action) {
      calls.push(action.kind + ':' + id);
      return answer(id, action.kind === 'resize' ? viewportSize(action.mode) : 'ok');
    },
    async read(id) { calls.push(`read:${id}`); return answer(id, JSON.stringify(page.read)); },
    async console(id, byAgent) { return answer(id, JSON.stringify(page.console), byAgent); },
    async network(id) { calls.push(`network:${id}`); return answer(id, JSON.stringify(page.network)); },
    async screenshot(id) { calls.push(`screenshot:${id}`); return answer(id, 'aW1n'); },
    async pickStart(id) { calls.push(`pickStart:${id}`); pickedResult = null; return { url: views.get(id)?.url ?? '', value: 'ok' }; },
    async pickPoll(id) {
      calls.push(`pickPoll:${id}`);
      const value = pickedResult ?? '';
      pickedResult = null;
      return { url: views.get(id)?.url ?? '', value };
    },
    async pickCancel(id) { calls.push(`pickCancel:${id}`); pickedResult = null; return { url: views.get(id)?.url ?? '', value: 'ok' }; },
  };
  const history = new Map<string, { back: string[]; forward: string[] }>();
  const histOf = (id: string) => {
    let h = history.get(id);
    if (!h) { h = { back: [], forward: [] }; history.set(id, h); }
    return h;
  };
  const state = async (id: string): Promise<BrowserPageState> => {
    const h = history.get(id);
    return {
      id, alive: views.has(id), visible: true, title: views.get(id)?.title ?? '', url: views.get(id)?.url ?? '', loading: false,
      canGoBack: Boolean(h?.back.length), canGoForward: Boolean(h?.forward.length), error: null, x: 0, y: 0, width: 0, height: 0,
    };
  };
  const navigate = async (id: string, url: string) => {
    calls.push(`navigate:${id}:${url}`);
    let next: string | undefined = url;
    while (next) {
      if (!permitted(id, next)) { blocked.set(id, next); return; }
      const current = views.get(id);
      if (current && current.url !== next) {
        const h = histOf(id);
        h.back.push(current.url);
        h.forward.length = 0;
      }
      views.set(id, { url: next, title: 'Page' });
      next = redirects.get(next);
    }
  };
  const back = async (id: string) => {
    calls.push(`back:${id}`);
    const h = histOf(id);
    const prev = h.back.pop();
    const current = views.get(id);
    if (prev && current) {
      h.forward.push(current.url);
      views.set(id, { url: prev, title: 'Page' });
    }
  };
  const forward = async (id: string) => {
    calls.push(`forward:${id}`);
    const h = histOf(id);
    const next = h.forward.pop();
    const current = views.get(id);
    if (next && current) {
      h.back.push(current.url);
      views.set(id, { url: next, title: 'Page' });
    }
  };
  const close = async (id: string) => {
    calls.push(`close:${id}`);
    views.delete(id);
    history.delete(id);
    granted.delete(id);
    blocked.delete(id);
  };
  const nothing = async () => {};
  const browser: BrowserApi = {
    listen: nothing, navigate, place: nothing, back, forward, reload: nothing, stop: nothing,
    find: async () => false, close, state, clearData: nothing, openExternal: nothing,
  };
  const setPickResult = (value: string | null) => { pickedResult = value; };
  return { agentBrowser, browser, views, granted, blocked, redirects, calls, page, setPickResult };
}
