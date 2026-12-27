// One interactive view: frame, actions, consent for network access and tool calls, and a text fallback.
// Moving between chat, panel and fullscreen keeps the same frame, so filters and the session survive.
import type { AppCsp } from '../../core/mcp/apps.js';
import { asList, isRecord, str, type Loose } from '../../core/untrusted.js';
import { getLocale, t } from '../../core/i18n/index.js';
import type { Platform } from '../../platform/contract.js';
import { createIcon } from '../icons.js';
import { currentIconMode, watchIconMode } from '../icon.js';
import { createUiButton } from '../primitives.js';
import { createAppBridge, ViewError, type AppBridge, type DisplayMode } from './bridge.js';
import { renderPermission, type PermissionRequest } from './permission.js';
import { createPlacement, type Placement } from './placement.js';
import { createProxyFrame, type ProxyFrame } from './proxy.js';
import { appStyleVariables } from './theme.js';

export type Permission = 'allow' | 'ask' | 'deny';

/** The panel lends one slot; a new view replaces the previous one. */
export interface AppDock {
  /** Show the slot and make `view` its only user. */
  attach: (view: { title: string; leave: () => void }) => HTMLElement | null;
  detach: (leave: () => void) => void;
}

export interface AppViewHost {
  platform: Platform;
  callTool: (name: string, args: Loose) => Promise<Loose>;
  readResource: (uri: string) => Promise<Loose>;
  /** Asked before every call, so a revoked connector stops at once. */
  permission: (tool: string) => Promise<Permission>;
  openLink: (url: string) => void;
  dock: AppDock | null;
}

export interface AppViewSource {
  title: string;
  server: string;
  tool: Loose;
  args: Loose;
  result: Loose;
  csp: AppCsp;
  border: boolean;
  html: () => Promise<string>;
  /** The view already lives in the panel, so only fullscreen is offered. */
  inPanel?: boolean;
  /** Tools the user already approved for this view. */
  granted?: string[];
}

export interface AppView { el: HTMLElement; close: () => void }

const MIN_HEIGHT = 120;
const MAX_HEIGHT = 720;
const TEXT_LIMIT = 4000;
/** Dragging the panel edge or the window reports one size after it settles. */
const RESIZE_DELAY = 120;

/** Network answers last for the app run, per connector and exact domain list. */
const networkAnswers = new Map<string, boolean>();

/** Readable part of a tool result, used when the view cannot be shown. */
export function resultText(result: Loose | undefined): string {
  return asList(result?.content).map(item => (isRecord(item) && item.type === 'text' ? str(item.text) : ''))
    .filter(Boolean).join('\n').slice(0, TEXT_LIMIT);
}

export function createAppView(source: AppViewSource, host: AppViewHost): AppView {
  const el = document.createElement('section');
  el.className = 'mcp-app';
  el.setAttribute('aria-label', source.title);
  const away = document.createElement('div');
  away.className = 'mcp-app-away';
  away.hidden = true;
  const stage = document.createElement('div');
  stage.className = source.border ? 'mcp-app-stage has-border' : 'mcp-app-stage';
  stage.dataset.placement = 'home';
  const bar = document.createElement('div');
  bar.className = 'mcp-app-bar';
  const notice = document.createElement('div');
  notice.className = 'mcp-app-notice';
  notice.setAttribute('role', 'status');
  notice.hidden = true;
  const body = document.createElement('div');
  body.className = 'mcp-app-body';
  stage.append(bar, notice, body);
  el.append(away, stage);

  let closed = false;
  let proxy: ProxyFrame | null = null;
  let bridge: AppBridge | null = null;
  const granted = new Set(source.granted);
  const asking = new Map<string, Promise<boolean>>();
  let questions: Promise<unknown> = Promise.resolve();
  let endQuestion: (() => void) | null = null;

  const name = document.createElement('span');
  name.className = 'mcp-app-title';
  name.textContent = source.title;
  const server = document.createElement('span');
  server.className = 'mcp-app-server';
  server.textContent = source.server;
  const actions = document.createElement('div');
  actions.className = 'mcp-app-actions';
  const panelButton = createUiButton({
    variant: 'icon', size: 'sm', icon: 'panel-right', ariaLabel: t('apps.to_panel'), title: t('apps.to_panel'),
    onClick: () => { if (placement.current() === 'panel') leave(); else toPanel(); },
  });
  panelButton.hidden = Boolean(source.inPanel) || !host.dock;
  const fullButton = createUiButton({
    variant: 'icon', size: 'sm', icon: 'maximize', ariaLabel: t('apps.to_full'), title: t('apps.to_full'),
    onClick: () => setMode(placement.current() === 'full' ? 'inline' : 'fullscreen'),
  });
  actions.append(panelButton, fullButton);
  bar.append(createIcon('layers', { size: 14 }), name, server, actions);
  const awayText = document.createElement('span');
  const awayButton = createUiButton({ label: t('apps.to_chat'), variant: 'ghost', size: 'sm', onClick: () => leave() });
  away.append(awayText, awayButton);

  const displayMode = (): DisplayMode => (placement.current() === 'full' ? 'fullscreen' : 'inline');
  const context = (): Loose => ({
    theme: currentIconMode(), displayMode: displayMode(), locale: getLocale(),
    styles: { variables: appStyleVariables() },
    // Only the card in the chat follows the view's height; the panel and fullscreen have a fixed one.
    containerDimensions: placement.current() === 'home' && !source.inPanel
      ? { width: body.clientWidth || undefined, maxHeight: MAX_HEIGHT }
      : { width: body.clientWidth || undefined, height: body.clientHeight || undefined },
  });
  const label = (button: HTMLButtonElement, text: string, icon: 'maximize' | 'minimize' | 'panel-right') => {
    button.setAttribute('aria-label', text);
    button.title = text;
    button.replaceChildren(createIcon(icon, { size: 14 }));
  };

  const placement = createPlacement(stage, (next: Placement) => {
    away.hidden = next === 'home' || Boolean(source.inPanel);
    awayText.textContent = next === 'panel' ? t('apps.in_panel') : t('apps.in_full');
    label(fullButton, next === 'full' ? t('apps.leave_full') : t('apps.to_full'), next === 'full' ? 'minimize' : 'maximize');
    label(panelButton, next === 'panel' ? t('apps.to_chat') : t('apps.to_panel'), 'panel-right');
    bridge?.setContext(context());
  });

  function setMode(mode: DisplayMode): DisplayMode {
    if (closed || mode === displayMode()) return displayMode();
    placement.move(mode === 'fullscreen' ? 'full' : placement.back());
    // The button stays in place, so it is also where focus returns after leaving fullscreen.
    fullButton.focus();
    return displayMode();
  }
  function toPanel() {
    const slot = host.dock?.attach({ title: source.title, leave });
    if (!slot) return;
    placement.move('panel', slot);
    panelButton.focus();
  }
  function goHome() {
    host.dock?.detach(leave);
    placement.move('home');
  }
  function leave() {
    if (closed || placement.current() === 'home') return;
    goHome();
    (panelButton.hidden ? fullButton : panelButton).focus();
  }
  stage.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || placement.current() !== 'full') return;
    event.preventDefault();
    event.stopPropagation();
    setMode('inline');
  });

  /** One question at a time. Closing the view answers "no". */
  function ask(request: PermissionRequest): Promise<boolean> {
    const next = questions.then(() => new Promise<boolean>(resolve => {
      if (closed) return resolve(false);
      const finish = (answer: boolean) => {
        endQuestion = null;
        notice.hidden = true;
        notice.replaceChildren();
        resolve(answer);
      };
      endQuestion = () => finish(false);
      renderPermission(notice, source.server, request, finish);
      notice.hidden = false;
    }));
    questions = next;
    return next;
  }

  async function callTool(tool: string, args: Loose): Promise<Loose> {
    const permission = await host.permission(tool);
    if (permission === 'deny') throw new ViewError(t('apps.denied'));
    if (permission === 'ask' && !granted.has(tool)) {
      let answer = asking.get(tool);
      if (!answer) {
        answer = ask({ tool, args });
        asking.set(tool, answer);
        void answer.finally(() => asking.delete(tool));
      }
      if (!await answer) throw new ViewError(t('apps.rejected'));
      granted.add(tool);
      // The connector may have been turned off while the question was open.
      if (await host.permission(tool) === 'deny') throw new ViewError(t('apps.denied'));
    }
    if (closed) throw new ViewError(t('apps.denied'));
    return host.callTool(tool, args);
  }

  async function network(): Promise<AppCsp> {
    const origins = [...new Set([...source.csp.connect, ...source.csp.resource])].sort();
    if (!origins.length) return source.csp;
    const key = JSON.stringify([source.server, origins]);
    let allowed = networkAnswers.get(key);
    if (allowed === undefined) {
      allowed = await ask({ origins });
      if (!closed) networkAnswers.set(key, allowed);
    }
    return allowed ? source.csp : { connect: [], resource: [] };
  }

  function stop() {
    proxy?.release();
    proxy?.frame.remove();
    proxy = null;
    bridge = null;
  }
  function fail(reason: string) {
    if (closed) return;
    stop();
    goHome();
    const message = document.createElement('p');
    message.className = 'mcp-app-error';
    message.setAttribute('role', 'alert');
    message.textContent = reason;
    const text = resultText(source.result);
    body.replaceChildren(message);
    body.style.height = '';
    actions.hidden = true;
    if (!text) return;
    const output = document.createElement('pre');
    output.className = 'mcp-app-text';
    output.textContent = text;
    body.append(output);
  }

  async function start() {
    try {
      const html = await source.html();
      const csp = await network();
      if (closed) return;
      const next = proxy = createProxyFrame(host.platform, source.title, csp);
      body.replaceChildren(next.frame);
      body.style.height = `${MIN_HEIGHT * 2}px`;
      bridge = createAppBridge({
        source: () => next.frame.contentWindow, html, tool: source.tool, args: source.args, result: source.result,
        context, callTool, readResource: host.readResource,
        openLink: async url => host.openLink(url),
        requestMode: setMode,
        onModes: modes => {
          fullButton.hidden = !modes.includes('fullscreen');
          if (fullButton.hidden) setMode('inline');
        },
        onSize: height => { body.style.height = `${Math.min(MAX_HEIGHT, Math.max(MIN_HEIGHT, Math.ceil(height)))}px`; },
        onReady: () => { stage.dataset.ready = 'true'; },
        onFail: fail,
      });
      await next.load();
    } catch (error) {
      void bridge?.close();
      fail(error instanceof Error ? error.message : t('apps.failed'));
    }
  }
  const unwatch = watchIconMode(() => bridge?.setContext(context()));
  let resizeTimer: ReturnType<typeof setTimeout> | undefined;
  const resized = typeof ResizeObserver === 'function' ? new ResizeObserver(() => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      // A hidden chat or tab has no size; the view keeps the last real one.
      if (!closed && body.clientWidth) bridge?.setContext(context());
    }, RESIZE_DELAY);
  }) : null;
  resized?.observe(body);

  // A long history only loads the views the user can see.
  const seen = typeof IntersectionObserver === 'function' ? new IntersectionObserver(entries => {
    if (!entries.some(entry => entry.isIntersecting)) return;
    seen?.disconnect();
    void start();
  }, { rootMargin: '300px' }) : null;
  if (seen) seen.observe(el);
  else void start();

  return {
    el,
    close() {
      if (closed) return;
      goHome();
      closed = true;
      endQuestion?.();
      seen?.disconnect();
      unwatch();
      resized?.disconnect();
      clearTimeout(resizeTimer);
      placement.release();
      const ending = bridge?.close();
      if (ending) void ending.finally(stop);
      else stop();
    },
  };
}
