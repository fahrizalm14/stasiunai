// User-selected extensions stay in the application's settings database.
import { commandArgs } from './cli-manager.js';
import { normalizePath } from './artifact-paths.js';
import { canGrantTurnMcp } from './turn-mcp.js';
import { asList, field, isList, isRecord, type Loose } from './untrusted.js';

const libraryKey = 'cli.skills.v1';
const skillName = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** The subset of the store used for extension settings (`getSetting`/`setSetting`). */
export interface SettingsRepo {
  getEffectiveChatLocations?(conversationId: string): Promise<{ workingPath: string; folderId?: string | null; originPath?: string; detached?: boolean }[]>;
  verifyChatFolder?(folderId: string, originPath: string): Promise<boolean>;
  getChatProject?(conversationId: string): Promise<{ id?: string; internalPath?: string | null; legacyExtensionRoot?: string | null } | null>;
  getSetting(key: string, fallback?: unknown): Promise<unknown>;
  setSetting(key: string, value: unknown): Promise<void>;
}

function itemName(item: unknown): string | undefined {
  const name = field(item, 'name');
  return typeof name === 'string' ? name : undefined;
}

function skillText(item: unknown): string | null {
  const text = field(item, 'text');
  return typeof text === 'string' ? text : null;
}

export interface McpServer {
  name: string;
  target: string;
  args: unknown[];
  enabled: boolean;
}

/** An MCP server as passed in a turn, including optional HTTP query and headers. */
export interface McpTurnServer extends McpServer {
  connectorId?: string;
  query?: string;
  headers?: Record<string, string>;
  /** Environment of a stdio server, used by the app-owned session and never passed in argv. */
  env?: Record<string, string>;
}

export interface McpTurnOptions {
  minimal?: boolean;
  sideChat?: boolean;
  remote?: boolean;
  permission?: string;
  onApproval?: unknown;
  mcpAccess?: boolean;
  mcpServers?: McpTurnServer[];
}

/**
 * Result of the legacy extension path. It has no catalog, so it never selects
 * skills, withholds MCP servers, or sets a catalog key; those fields stay absent.
 */
export interface ChatTurnExtensions {
  mcpServers: McpTurnServer[];
  suffix: string;
  catalogKey?: string;
  expandedBuiltins?: string[];
  selected?: string[];
  withheldMcp?: string[];
}

// Library entries are read as unknown. Malformed entries are never dropped on save; only the entry being replaced is removed.
export function skillLibrary(repo: SettingsRepo) {
  const all = async (): Promise<unknown[]> => asList(await repo.getSetting(libraryKey, []));
  return {
    base: 'Pustaka StasiunAI',
    async list(): Promise<string[]> {
      return (await all()).map(itemName).filter((name): name is string => name !== undefined).sort();
    },
    async read(name: string): Promise<string | null> {
      return skillText((await all()).find(item => itemName(item) === name)) ?? null;
    },
    async save(name: string, text: string | null, previous: string | null = null): Promise<void> {
      if (!skillName.test(name) || name.length > 64) throw new Error('Nama skill tidak valid.');
      const items = await all();
      if (skillText(items.find(item => itemName(item) === name)) !== previous) throw new Error('Skill berubah atau sudah ada. Buka ulang.');
      const next = items.filter(item => itemName(item) !== name);
      if (text !== null) {
        const header = text.replace(/\r\n/g, '\n').match(/^---\n([\s\S]*?)\n---(?:\n|$)/)?.[1] || '';
        if (header.match(/^name:[ \t]*(.+)$/m)?.[1].trim() !== name || !/^description:[ \t]*\S/m.test(header)
          || new TextEncoder().encode(text).length > 32768) throw new Error('Periksa name, description, dan batas 32 KiB.');
        next.push({ name, text });
      }
      await repo.setSetting(libraryKey, next);
    },
  };
}

export function validateServer(input: unknown): McpServer {
  const record: Loose = isRecord(input) ? input : {};
  const { name, target, args, enabled } = record;
  if (typeof name !== 'string' || typeof target !== 'string' || !isList(args)
    || !/^[a-zA-Z0-9_][a-zA-Z0-9_-]{0,63}$/.test(name) || ['__proto__', 'constructor', 'prototype'].includes(name)) {
    throw new Error('Nama server harus berupa huruf, angka, garis bawah, atau tanda hubung.');
  }
  commandArgs({ agent: 'codex', section: 'mcp', action: 'add', name, target, args });
  if (JSON.stringify([target, args]).length > 4096) throw new Error('Konfigurasi server terlalu panjang.');
  return { name, target, args, enabled: enabled === true };
}

export function serverStore(repo: SettingsRepo, agent: string, cwd: string | undefined) {
  if (!['claude', 'codex', 'agy'].includes(agent) || !cwd?.startsWith('/')) throw new Error('Folder chat tidak tersedia.');
  const key = 'cli.mcp.v1:' + agent + ':' + normalizePath(cwd);
  const list = async (): Promise<McpServer[]> => asList(await repo.getSetting(key, [])).map(item => validateServer(item));
  return {
    list,
    async save(name: string, server: McpServer | null, previous: McpServer | null = null): Promise<void> {
      const items = await list();
      const old = items.find(item => item.name === name) ?? null;
      if (JSON.stringify(old) !== JSON.stringify(previous)) throw new Error('Daftar berubah. Muat ulang dahulu.');
      const next = items.filter(item => item.name !== name);
      if (server) {
        if (name !== server.name) throw new Error('Nama server berubah.');
        next.push(validateServer(server));
      }
      await repo.setSetting(key, next);
    },
  };
}

export async function chatExtensions(
  repo: SettingsRepo | null,
  agent: string,
  cwd: string | undefined,
  prompt: string,
  opts: McpTurnOptions & { permission?: string },
): Promise<ChatTurnExtensions> {
  const result: ChatTurnExtensions = { mcpServers: [], suffix: '' };
  if (!repo || opts.remote || opts.minimal || opts.sideChat) return result;
  const match = /^\/skill[ \t]+([a-z0-9-]+)(?:\s|$)/.exec(prompt.trimStart());
  if (match) {
    const text = await skillLibrary(repo).read(match[1]);
    if (!text) throw new Error('Skill tidak tersedia di pustaka StasiunAI.');
    result.suffix = '\n\nSkill yang dipilih pengguna. Tetap ikuti izin dan permintaan saat ini.\n' + text;
  }
  if (['claude', 'codex', 'agy'].includes(agent) && cwd?.startsWith('/')
    && (opts.permission === 'edit' || opts.permission === 'ask')) {
    result.mcpServers = (await serverStore(repo, agent, cwd).list()).filter(item => item.enabled);
  }
  return result;
}

export function endpoint(server: { target: string, query?: string, headers?: Record<string, string> }): { url: string, headers: Record<string, string> } {
  const url = server.target + (server.query ? '?' + new URLSearchParams(server.query).toString() : '');
  return { url, headers: server.headers ?? {} };
}

export function serverConfig(opts: McpTurnOptions, agent: string): Record<string, Record<string, unknown>> {
  const entries: [string, Record<string, unknown>][] = [];
  if (!opts.minimal && !opts.sideChat && !opts.remote &&
    (opts.permission === 'edit' || (opts.permission === 'ask' && opts.onApproval)
      || (opts.mcpAccess === true && canGrantTurnMcp({ ...opts, agent })))) {
    for (const item of opts.mcpServers ?? []) {
      const { name, target, args, enabled } = validateServer(item);
      // `env` can hold package secrets. Such a server only runs behind the relay, which passes no environment on.
      if (!enabled || 'env' in item) continue;
      const local = target.startsWith('/');
      const { url, headers } = endpoint(item);
      const config: Record<string, unknown> = local ? { command: target, args } : { url };
      if (!local && Object.keys(headers).length) config[agent === 'codex' ? 'http_headers' : 'headers'] = headers;
      if (agent === 'claude') config.type = local ? 'stdio' : 'http';
      entries.push([name, config]);
    }
  }
  return Object.fromEntries(entries);
}

// Codex accepts a TOML inline table, not JSON object syntax.
export function codexServers(opts: McpTurnOptions): string {
  const entries = Object.entries(serverConfig(opts, 'codex')).map(([name, value]) => {
    const fields = Object.entries(value).map(([key, item]) => key + '=' + (key === 'http_headers'
      ? '{' + Object.entries(isRecord(item) ? item : {}).map(([k, v]) => JSON.stringify(k) + '=' + JSON.stringify(v)).join(',') + '}'
      : JSON.stringify(item)));
    return name + '={' + fields.join(',') + '}';
  });
  return 'mcp_servers={' + entries.join(',') + '}';
}
