// Limits of one agent turn on the Browser of its own chat: local servers are open, every other site needs the
// user's permission, and access ends at once on take-over. The native side enforces the same limits again.
// Error messages here are read by the model, so they are in English.
import type { AgentBrowserApi, AgentPageAnswer } from '../../platform/agent-browser.js';
import type { BrowserPageState } from '../../platform/contract.js';
import { resolveBrowserUrl } from '../browser-url.js';
import { errorCode } from './error-code.js';

const MAX_HOPS = 5;

/** A problem that is explained to the model as the result of its tool call. */
export class AccessError extends Error {}

export interface AgentTabInfo {
  id: string;
  title: string;
  url: string;
  activeForAgent: boolean;
  activeForUser: boolean;
  /** True when the tab is on a site the agent may not inspect yet. */
  restricted?: boolean;
}

/** The Browser page (and tabs) that belong to one chat. */
export interface AgentPage {
  id: string;
  /** Last address of the chat's agent tab, also when its view is gone. */
  url: () => string | null;
  navigate: (url: string) => Promise<void>;
  listTabs?: () => AgentTabInfo[];
  openTab?: () => { id: string } | { error: string };
  selectTab?: (tabId: string) => boolean;
  back?: () => Promise<void>;
  forward?: () => Promise<void>;
}

export interface AccessLimits {
  /** Wait for the user's answer about a site. Codex gives up on a tool call after about 60 seconds. */
  ask: number;
  load: number;
  /** Everything within one tool call. */
  call: number;
  poll: number;
}

export interface AccessDeps {
  api: AgentBrowserApi;
  state: (id: string) => Promise<BrowserPageState>;
  page: () => AgentPage;
  /** Sites the user allowed for this chat. */
  origins: Set<string>;
  ask: (origin: string) => Promise<boolean>;
  /** The agent gets access for the first time in this turn. */
  onStart: () => void;
  /** Called every time the agent explicitly opens a page (never on click/scroll/read). */
  onOpen?: () => void;
  ownHref: string;
  limits?: Partial<AccessLimits>;
}

export interface PageResult { state: BrowserPageState; notes: string[] }
export interface PageAnswer extends PageResult { answer: AgentPageAnswer }

export interface BrowserAccess {
  open: (input: string, signal: AbortSignal) => Promise<PageResult>;
  use: (read: (id: string, op: Operation) => Promise<AgentPageAnswer>, signal: AbortSignal) => Promise<PageAnswer>;
  listTabs: () => AgentTabInfo[];
  newTab: (input: string | null, signal: AbortSignal) => Promise<{ tabId: string; result?: PageResult }>;
  selectTab: (tabId: string, signal: AbortSignal) => Promise<AgentTabInfo>;
  go: (dir: 'back' | 'forward', signal: AbortSignal) => Promise<PageResult>;
  /** End the access for the rest of the turn. Resolves once the native side refuses the agent. */
  stop: () => Promise<void>;
}

interface Operation { until: <T>(work: Promise<T>) => Promise<T>; left: (max: number) => number }

const ENDED = 'The user took over the Browser. Access has ended for this turn; do not try again. Continue without it.';
const sleep = (ms: number) => new Promise<void>(resolve => { setTimeout(resolve, ms); });
/** Only the site is reported: the rest of a refused address can hold sign-in codes. */
const originOf = (url: string) => URL.canParse(url) ? new URL(url).origin : 'an unknown address';

export function createBrowserAccess(deps: AccessDeps): BrowserAccess {
  const { api, origins } = deps;
  const limits: AccessLimits = { ask: 35_000, load: 15_000, call: 50_000, poll: 120, ...deps.limits };
  const asks = new Map<string, Promise<boolean>>();
  const refused = new Set<string>();
  const halts = new Set<(error: Error) => void>();
  const grantedIds = new Set<string>();
  let queue: Promise<unknown> = Promise.resolve();
  let granting: Promise<void> | null = null;
  let started = false;
  let ended = false;
  let revoked = false;

  /** Calls run one after another. Take-over and cancellation interrupt every wait of the running call. */
  function run<T>(signal: AbortSignal, job: (op: Operation) => Promise<T>): Promise<T> {
    const result = queue.then(async () => {
      let halt = (_error: Error) => {};
      const halted = new Promise<never>((_, reject) => { halt = reject; });
      halted.catch(() => {});
      const cancel = () => halt(new AccessError('The call was cancelled.'));
      const stopAt = Date.now() + limits.call;
      const check = () => {
        if (ended) throw new AccessError(ENDED);
        if (signal.aborted) throw new AccessError('The call was cancelled.');
      };
      const timer = setTimeout(() => halt(new AccessError('The Browser did not respond in time.')), limits.call);
      halts.add(halt);
      signal.addEventListener('abort', cancel);
      try {
        check();
        return await job({
          async until(work) {
            const value = await Promise.race([work, halted]);
            check();
            return value;
          },
          left: max => Math.max(0, Math.min(max, stopAt - Date.now())),
        });
      } finally {
        clearTimeout(timer);
        halts.delete(halt);
        signal.removeEventListener('abort', cancel);
      }
    });
    queue = result.catch(() => {});
    return result;
  }

  function resolve(input: string, redirected = false) {
    const target = resolveBrowserUrl(input, deps.ownHref);
    if (!('error' in target)) return target;
    if (redirected) throw new AccessError(`The page tried to go to ${originOf(input)}, which the Browser cannot open.`);
    throw new AccessError(target.error === 'insecure' ? 'Plain http is only available for servers on this computer. Use https.'
      : target.error === 'self' ? 'That address belongs to StasiunAI itself and cannot be opened.'
        : 'That is not a valid http or https address.');
  }

  function askOnce(origin: string) {
    let answer = asks.get(origin);
    if (!answer) {
      answer = deps.ask(origin).catch(() => false).then(allowed => {
        asks.delete(origin);
        if (ended) return false;
        (allowed ? origins : refused).add(origin);
        return allowed;
      });
      asks.set(origin, answer);
    }
    return answer;
  }

  async function permit(op: Operation, target: { url: string; local: boolean }) {
    const origin = originOf(target.url);
    if (target.local || origins.has(origin)) return;
    if (refused.has(origin)) throw new AccessError(`The user refused access to ${origin}. Do not ask again.`);
    const answer = await op.until(Promise.race([askOnce(origin), sleep(op.left(limits.ask)).then(() => null)]));
    if (answer === null) {
      throw new AccessError(`Still waiting for the user to allow ${origin} in StasiunAI. Call the tool again to keep waiting, or continue without it.`);
    }
    if (!answer) throw new AccessError(`The user refused access to ${origin}. Do not ask again.`);
  }

  async function grant(op: Operation, id: string) {
    const first = !started;
    started = true;
    grantedIds.add(id);
    granting = api.allow(id, [...origins]);
    await op.until(granting);
    if (first) deps.onStart();
  }

  async function settle(op: Operation, id: string) {
    const deadline = Date.now() + op.left(limits.load);
    let quiet = 0;
    for (;;) {
      const state = await op.until(deps.state(id));
      quiet = state.loading ? 0 : quiet + 1;
      if (quiet > 1 || Date.now() >= deadline) return state;
      await op.until(sleep(limits.poll));
    }
  }

  async function visit(op: Operation, input: string, announceOpen: boolean): Promise<PageResult> {
    const page = deps.page();
    let target = resolve(input);
    for (let hop = 0; hop < MAX_HOPS; hop += 1) {
      await permit(op, target);
      await grant(op, page.id);
      await op.until(api.blocked(page.id));
      await op.until(page.navigate(target.url));
      if (announceOpen) deps.onOpen?.();
      const state = await settle(op, page.id);
      const next = await op.until(api.blocked(page.id));
      if (!next) return { state, notes: stateNotes(state) };
      target = resolve(next, true);
    }
    throw new AccessError('The page keeps redirecting to other sites.');
  }

  function loadFailedMessage(code: number) {
    if (code === -1022) {
      return 'The page failed to load (-1022): macOS App Transport Security blocked plain http for this address. Use https, localhost, 127.0.0.1, or [::1].';
    }
    return `The page failed to load (${code}). Check that the server is running and the address is right.`;
  }

  function stateNotes(state: BrowserPageState) {
    if (state.error) return [loadFailedMessage(state.error.code)];
    return state.loading ? ['The page is still loading, so its content may be incomplete.'] : [];
  }

  async function use(op: Operation, read: (id: string, op: Operation) => Promise<AgentPageAnswer>): Promise<PageAnswer> {
    const page = deps.page();
    const last = page.url();
    const reload = async (): Promise<PageResult> => {
      if (!last) throw new AccessError('No page is open in the Browser of this chat. Call browser_open first.');
      const result = await visit(op, last, false);
      return { ...result, notes: ['The page had been unloaded to save memory and was loaded again. Its state, such as form input or an open dialog, may have changed.', ...result.notes] };
    };

    let current = await op.until(deps.state(page.id));
    let result: PageResult | null = null;
    if (!current.alive) result = await reload();
    else {
      await permit(op, resolve(current.url || last || ''));
      await grant(op, page.id);
      if (current.loading) current = await settle(op, page.id);
    }
    const activeState = result?.state ?? current;
    if (activeState.error) throw new AccessError(loadFailedMessage(activeState.error.code));
    let answer: AgentPageAnswer;
    try {
      answer = await op.until(read(page.id, op));
    } catch (error) {
      if (errorCode(error) !== 'ENOENT' || result) throw explained(error);
      result = await reload();
      answer = await op.until(read(page.id, op)).catch((failure: unknown) => { throw explained(failure); });
    }
    const { state, notes } = result ?? { state: current, notes: stateNotes(current) };
    const next = await op.until(api.blocked(page.id));
    if (next) notes.push(`The page tried to go to ${originOf(next)}, which the user has not allowed. Open it with browser_open to ask the user.`);
    return { answer, state, notes };
  }

  function explained(error: unknown) {
    if (error instanceof AccessError) return error;
    const code = errorCode(error);
    if (code === 'EPERM') return new AccessError(ENDED);
    if (code === 'EACCES') return new AccessError('The page is on a site the user has not allowed. Open it with browser_open to ask the user.');
    if (code === 'ELOAD') {
      const match = /\((-?\d+)\)/.exec(error instanceof Error ? error.message : '');
      return new AccessError(match ? loadFailedMessage(Number(match[1])) : 'The page failed to load. Check that the server is running and the address is right.');
    }
    if (code === 'ETIMEDOUT') return new AccessError('The page did not respond in time. It may be busy or stuck in a loop.');
    if (code === 'ENOENT') return new AccessError('The page was closed. Open it again with browser_open.');
    return new AccessError('The Browser could not read the page.');
  }

  function redactTab(tab: AgentTabInfo): AgentTabInfo {
    if (!tab.url) return tab;
    const target = resolveBrowserUrl(tab.url, deps.ownHref);
    if (!('error' in target) && (target.local || origins.has(originOf(target.url)))) return tab;
    const origin = URL.canParse(tab.url) ? new URL(tab.url).origin : '';
    return {
      id: tab.id,
      title: '',
      url: origin === 'null' ? '' : origin,
      activeForAgent: tab.activeForAgent,
      activeForUser: tab.activeForUser,
      restricted: true,
    };
  }

  function listTabs(): AgentTabInfo[] {
    const page = deps.page();
    const tabs = page.listTabs
      ? page.listTabs()
      : [{ id: page.id, title: '', url: page.url() ?? '', activeForAgent: true, activeForUser: true }];
    return tabs.map(redactTab);
  }

  async function go(op: Operation, dir: 'back' | 'forward'): Promise<PageResult> {
    const page = deps.page();
    const move = dir === 'back' ? page.back : page.forward;
    if (!move) throw new AccessError('History navigation is not available in this Browser.');
    const last = page.url();
    const current = await op.until(deps.state(page.id));
    if (!current.alive) throw new AccessError(last ? 'The page was unloaded. Call browser_open first.' : 'No page is open in the Browser of this chat. Call browser_open first.');
    await permit(op, resolve(current.url || last || ''));
    await grant(op, page.id);
    if (dir === 'back' && !current.canGoBack) throw new AccessError('There is no previous page in this tab.');
    if (dir === 'forward' && !current.canGoForward) throw new AccessError('There is no next page in this tab.');
    await op.until(api.blocked(page.id));
    await op.until(move());
    const state = await settle(op, page.id);
    const notes = stateNotes(state);
    const next = await op.until(api.blocked(page.id));
    if (next) notes.push(`The page tried to go to ${originOf(next)}, which the user has not allowed. Open it with browser_open to ask the user.`);
    return { state, notes };
  }

  return {
    open: (input, signal) => run(signal, op => visit(op, input, true)),
    use: (read, signal) => run(signal, op => use(op, read)),
    listTabs,
    newTab: (input, signal) => run(signal, async op => {
      if (input) resolve(input);
      const page = deps.page();
      if (!page.openTab) throw new AccessError('Multiple tabs are not available in this Browser.');
      const created = page.openTab();
      if ('error' in created) throw new AccessError(created.error);
      if (input) {
        const result = await visit(op, input, true);
        return { tabId: created.id, result };
      }
      return { tabId: created.id };
    }),
    selectTab: (tabId, signal) => run(signal, async () => {
      const page = deps.page();
      if (!page.selectTab || !page.selectTab(tabId)) {
        throw new AccessError('Tab not found in this chat. Use browser_tab_list to see the tabs of this chat.');
      }
      const tab = listTabs().find(item => item.id === tabId);
      if (!tab) throw new AccessError('Tab not found in this chat.');
      return tab;
    }),
    go: (dir, signal) => run(signal, op => go(op, dir)),
    async stop() {
      if (revoked) return;
      ended = true;
      for (const halt of halts) halt(new AccessError(ENDED));
      if (!grantedIds.size) return;
      const ids = [...grantedIds];
      await Promise.all(ids.map(id => api.allow(id, null)));
      // A grant that was already on its way must not outlive the take-over.
      await granting?.catch(() => {});
      await Promise.all(ids.map(id => api.allow(id, null)));
      revoked = true;
    },
  };
}
