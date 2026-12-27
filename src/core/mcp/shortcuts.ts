// Shortcuts open a tool with a view directly, without an agent. Only the connector and tool identity is stored.
import { isRecord, isList, str, type Loose } from '../untrusted.js';
import { activeMcp, mcpServerOf, type McpItem } from '../extensions.js';
import { appResourceUri, toolVisibleTo, type AppResource } from './apps.js';
import { activeConnector, connectorProblem, type ConnectorScope } from './connectors.js';
import type { McpHub } from './hub.js';
import type { McpTool } from './session.js';
import { toolTitle } from './snapshot.js';

export interface AppShortcut {
  id: string;
  /** Settings identity of the connector: scope, name and address, never credentials. */
  connector: string;
  server: string;
  tool: string;
  title: string;
}

export interface PreparedTool { scope: ConnectorScope; shortcut: AppShortcut; session: string; tool: McpTool }
export interface OpenedTool extends PreparedTool { args: Loose; result: Loose; resource: AppResource }

const MAX_SHORTCUTS = 50;
const settingKey = (scope: ConnectorScope) => 'mcp.shortcuts.v1:' + scope.folder;
export const connectorId = (item: McpItem) => item.authKey;

function shortcutOf(value: unknown): AppShortcut | null {
  if (!isRecord(value)) return null;
  const [id, connector, server, tool, title] = [value.id, value.connector, value.server, value.tool, value.title].map(str);
  return id && connector && server && tool ? { id, connector, server, tool, title: title || tool } : null;
}

export async function listShortcuts(scope: ConnectorScope): Promise<AppShortcut[]> {
  const saved = await scope.repo.getSetting(settingKey(scope), []);
  return isList(saved) ? saved.map(shortcutOf).filter(item => item !== null).slice(0, MAX_SHORTCUTS) : [];
}

export async function addShortcut(scope: ConnectorScope, shortcut: AppShortcut): Promise<void> {
  const saved = await listShortcuts(scope);
  if (saved.some(item => item.id === shortcut.id)) return;
  if (saved.length >= MAX_SHORTCUTS) throw new Error(`Maksimal ${MAX_SHORTCUTS} pintasan per folder.`);
  await scope.repo.setSetting(settingKey(scope), [...saved, shortcut]);
}

export async function removeShortcut(scope: ConnectorScope, id: string): Promise<void> {
  await scope.repo.setSetting(settingKey(scope), (await listShortcuts(scope)).filter(item => item.id !== id));
}

const direct = (tool: McpTool) => Boolean(appResourceUri(tool)) && toolVisibleTo(tool, 'app');

async function openConnector(hub: McpHub, scope: ConnectorScope, item: McpItem) {
  return hub.open({ owner: 'shortcut:' + scope.folder, cwd: scope.folder, server: await mcpServerOf(scope.platform, scope.repo, item) });
}

export interface Candidates { connectors: number; tools: AppShortcut[]; errors: string[] }

/** Tools the user can add. This starts the active connectors and lists their tools, but runs none of them. */
export async function shortcutCandidates(hub: McpHub, scope: ConnectorScope): Promise<Candidates> {
  const active = await activeMcp(scope.platform, scope.repo, scope.folder, scope.chatId);
  const saved = new Set((await listShortcuts(scope)).map(item => item.id));
  const errors: string[] = [];
  const found = await Promise.all(active.map(async item => {
    try {
      const { tools } = await openConnector(hub, scope, item);
      return tools.filter(direct).map((tool): AppShortcut => ({
        id: JSON.stringify([connectorId(item), tool.name]), connector: connectorId(item), server: item.name,
        tool: tool.name, title: toolTitle(tool),
      }));
    } catch (error) {
      errors.push(`${item.name}: ${error instanceof Error ? error.message : 'tidak dapat dibuka.'}`);
      return [];
    }
  }));
  return { connectors: active.length, tools: found.flat().filter(item => !saved.has(item.id)), errors };
}

/** Check permission and connect. The tool is not called yet. */
export async function prepareShortcut(hub: McpHub, scope: ConnectorScope, shortcut: AppShortcut): Promise<PreparedTool> {
  const match = (item: McpItem) => connectorId(item) === shortcut.connector;
  const item = await activeConnector(scope, match);
  if (!item) throw new Error(await connectorProblem(scope, shortcut.server, match));
  const { session, tools } = await openConnector(hub, scope, item);
  const tool = tools.find(entry => entry.name === shortcut.tool);
  if (!tool) throw new Error(`Alat ${shortcut.title} sudah tidak ada di konektor ${shortcut.server}. Hapus pintasan ini.`);
  if (!direct(tool)) throw new Error(`Alat ${shortcut.title} berubah dan tidak lagi dapat dibuka langsung.`);
  return { scope, shortcut, session, tool };
}

/** Run the tool once, after the user pressed run. The view is read first, so a broken view runs nothing. */
export async function runShortcut(hub: McpHub, prepared: PreparedTool, args: Loose): Promise<OpenedTool> {
  const { scope, shortcut, session, tool } = prepared;
  const match = (item: McpItem) => connectorId(item) === shortcut.connector;
  if (!await activeConnector(scope, match)) throw new Error(await connectorProblem(scope, shortcut.server, match));
  const uri = appResourceUri(tool);
  if (!uri) throw new Error('Alat ini tidak punya tampilan.');
  const resource = await hub.view(session, uri);
  return { ...prepared, args, resource, result: await hub.call(session, tool.name, args, 'host') };
}

