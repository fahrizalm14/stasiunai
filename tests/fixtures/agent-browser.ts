import type { AgentBrowserApi } from '../../src/platform/agent-browser.js';
import type { BrowserApi, BrowserPageState } from '../../src/platform/contract.js';

const fail = (code: string) => Object.assign(new Error(code), { code });
const isLocal = (url: string) => new URL(url).hostname === 'localhost';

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
  const agentBrowser: AgentBrowserApi = {
    async allow(id, origins) {
      calls.push(`allow:${id}:${origins ? origins.join(',') || 'local' : 'none'}`);
      if (origins) granted.set(id, origins); else granted.delete(id);
    },
    async blocked(id) { const url = blocked.get(id) ?? null; blocked.delete(id); return url; },
    async action(id, action) {
      calls.push(action.kind + ':' + id);
      return answer(id, action.kind === 'resize' ? '390x844' : 'ok');
    },
    async read(id) { calls.push(`read:${id}`); return answer(id, JSON.stringify(page.read)); },
    async console(id, byAgent) { return answer(id, JSON.stringify(page.console), byAgent); },
    async screenshot(id) { calls.push(`screenshot:${id}`); return answer(id, 'aW1n'); },
  };
  const state = async (id: string): Promise<BrowserPageState> => ({
    id, alive: views.has(id), visible: true, title: views.get(id)?.title ?? '', url: views.get(id)?.url ?? '', loading: false,
    canGoBack: false, canGoForward: false, error: null, x: 0, y: 0, width: 0, height: 0,
  });
  const navigate = async (id: string, url: string) => {
    calls.push(`navigate:${id}:${url}`);
    let next: string | undefined = url;
    while (next) {
      if (!permitted(id, next)) { blocked.set(id, next); return; }
      views.set(id, { url: next, title: 'Page' });
      next = redirects.get(next);
    }
  };
  const nothing = async () => {};
  const browser: BrowserApi = {
    listen: nothing, navigate, place: nothing, back: nothing, forward: nothing, reload: nothing, stop: nothing,
    find: async () => false, close: nothing, state, clearData: nothing, openExternal: nothing,
  };
  return { agentBrowser, browser, views, granted, blocked, redirects, calls, page };
}
