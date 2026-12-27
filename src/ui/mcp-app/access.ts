// Connects views to the app: which session they use, what they may call right now, and where links open.
import { activeConnector, type ConnectorScope } from '../../core/mcp/connectors.js';
import type { McpItem } from '../../core/extensions.js';
import type { McpHub } from '../../core/mcp/hub.js';
import { readSnapshotHtml } from '../../core/mcp/snapshot.js';
import {
  addShortcut, listShortcuts, prepareShortcut, removeShortcut, runShortcut, shortcutCandidates, 
  type AppShortcut, type OpenedTool, type PreparedTool,
} from '../../core/mcp/shortcuts.js';
import { mcpHubFor } from '../../core/mcp/turn.js';
import type { AppSnapshot } from '../../core/types.js';
import type { Loose } from '../../core/untrusted.js';
import { t } from '../../core/i18n/index.js';
import { createAppView, type AppDock, type AppView, type AppViewHost, type Permission } from './view.js';

export interface AppAccessDeps {
  /** Folder, chat and platform of the active chat; null before the app is ready. */
  scope: () => ConnectorScope | null;
  /** Permission preset of the active chat, read again for every call. */
  preset: () => string;
  openLink: (url: string) => void;
  dock: () => AppDock | null;
}

export function createAppAccess(deps: AppAccessDeps) {
  function hostFor(scope: ConnectorScope, session: string | undefined, match: (item: McpItem) => boolean, preset: () => string): AppViewHost {
    const hub: McpHub = mcpHubFor(scope.platform);
    const active = () => {
      if (!session) throw new Error(t('apps.failed'));
      return session;
    };
    return {
      platform: scope.platform, openLink: deps.openLink, dock: deps.dock(),
      async permission(): Promise<Permission> {
        if (!await activeConnector(scope, match)) return 'deny';
        return preset() === 'edit' ? 'allow' : 'ask';
      },
      callTool: async (name, args) => hub.call(active(), name, args, 'app'),
      async readResource(uri) {
        if (!await activeConnector(scope, match)) throw new Error(t('apps.denied'));
        return hub.read(active(), uri);
      },
    };
  }

  /** View opened from a shortcut. Pressing run approved its own tool; every other tool is asked about. */
  function shortcutView({ scope, shortcut, session, tool, args, result, resource }: OpenedTool): AppView {
    return createAppView({
      title: shortcut.title, server: shortcut.server, tool, args, result, border: resource.border,
      csp: resource.csp, html: async () => resource.html, inPanel: true, granted: [tool.name],
    }, hostFor(scope, session, item => item.authKey === shortcut.connector, () => 'ask'));
  }

  const needScope = () => {
    const scope = deps.scope();
    if (!scope) throw new Error(t('apps.failed'));
    return scope;
  };

  return {
    /** Data source of the Aplikasi tab, for the folder of the active chat. */
    tab: {
      folder: () => deps.scope()?.folder ?? '',
      list: async () => { const scope = deps.scope(); return scope ? listShortcuts(scope) : []; },
      candidates: async () => { const scope = needScope(); return shortcutCandidates(mcpHubFor(scope.platform), scope); },
      add: async (shortcut: AppShortcut) => addShortcut(needScope(), shortcut),
      remove: async (id: string) => removeShortcut(needScope(), id),
      prepare: async (shortcut: AppShortcut) => { const scope = needScope(); return prepareShortcut(mcpHubFor(scope.platform), scope, shortcut); },
      run: async (prepared: PreparedTool, args: Loose) => runShortcut(mcpHubFor(prepared.scope.platform), prepared, args),
      createView: (opened: OpenedTool) => shortcutView(opened),
    },
    /** View of a finished agent call. It is built from the stored result, so opening history runs nothing. */
    chatView(app: AppSnapshot): AppView | null {
      const scope = deps.scope();
      const { html, csp } = app;
      if (!scope || !html) return null;
      const preset = deps.preset();
      return createAppView({
        title: app.title, server: app.server, tool: { name: app.tool, inputSchema: { type: 'object' } },
        args: app.args ?? {}, result: app.result ?? {}, border: app.border !== false,
        csp: csp ?? { connect: [], resource: [] }, html: () => readSnapshotHtml(scope.platform, html),
      }, hostFor(scope, app.session, item => app.connectorId ? item.authKey === app.connectorId : item.name === app.server,
        () => (deps.scope()?.chatId === scope.chatId ? deps.preset() : preset)));
    },
  };
}
