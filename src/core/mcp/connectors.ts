// Connector permission as it is right now. Views and shortcuts ask here before every call, so turning a
// connector off takes effect at once.
import type { Platform } from '../../platform/contract.js';
import type { SettingsRepo } from '../chat-extensions.js';
import { activeMcp, catalog, type McpItem } from '../extensions.js';
import type { McpHub } from './hub.js';

export interface ConnectorScope {
  platform: Platform;
  repo: SettingsRepo;
  folder: string;
  chatId: string | null;
}

export async function activeConnector(scope: ConnectorScope, match: (item: McpItem) => boolean): Promise<McpItem | null> {
  return (await activeMcp(scope.platform, scope.repo, scope.folder, scope.chatId)).find(match) ?? null;
}

/** Why a connector cannot be used, in words that tell the user what to do. */
export async function connectorProblem(scope: ConnectorScope, name: string, match: (item: McpItem) => boolean): Promise<string> {
  const { items } = await catalog(scope.platform, scope.repo, scope.folder, scope.chatId, 'MCP');
  const item = items.find((entry): entry is McpItem => entry.kind === 'MCP' && match(entry));
  if (!item) return `Konektor ${name} sudah dihapus atau alamatnya berubah. Hapus pintasan ini lalu tambahkan lagi.`;
  if (!item.trusted) return `Konektor ${name} belum diizinkan. Aktifkan di menu Plugin lalu coba lagi.`;
  if (!item.enabled) return `Konektor ${name} tidak aktif. Aktifkan di menu Plugin lalu coba lagi.`;
  return `Konektor ${name} digantikan konektor proyek dengan nama yang sama.`;
}

/** End the running sessions of a connector that is being turned off, changed or removed; an owner limits it to one chat. */
export function endConnector(hub: McpHub, item: Pick<McpItem, 'name' | 'authKey'>, owner: string | null = null): Promise<void> {
  return hub.revoke(item.name, null, owner, item.authKey);
}
