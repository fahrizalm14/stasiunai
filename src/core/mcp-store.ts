// Connectors of one location, stored in its `mcp.json`: HTTP servers and installed MCPB packages.
import type { Platform } from '../platform/contract.js';
import { validateServer, type McpTurnServer } from './chat-extensions.js';
import { decodeFileText, readBoundedFile, realPath } from './scoped-files.js';
import { field, isRecord, str, type Loose } from './untrusted.js';

/** HTTP auth as stored per server: optional headers, bearer token and query parameters. */
export interface HttpAuth {
  headers?: Record<string, unknown>;
  bearer?: unknown;
  query?: Record<string, unknown>;
}

/** Installed MCPB package behind a connector. The folder changes with every version, the connector does not. */
export interface BundleRef {
  version: string;
  /** Install folder below `<base>/mcpb/<name>/`. */
  dir: string;
  /** File name the user installed from. */
  source: string;
}

/** A validated MCP server: a URL with headers and query, or a local package started with its own environment. */
export type HttpServer = McpTurnServer & {
  headers: Record<string, string>;
  query: string;
  bundle?: BundleRef;
  env?: Record<string, string>;
  /** Sensitive configuration values, only used to mask diagnostics. */
  secrets?: string[];
};

export interface McpStore {
  items: HttpServer[];
  save(name: string, source?: string | BundleRef | null): Promise<void>;
}

export function httpServer(name: string, target: string, auth: HttpAuth = {}): HttpServer {
  if (!/^https?:\/\//.test(target) || /[\s?#]/.test(target)) throw new Error('Gunakan URL HTTP atau HTTPS.');
  const server = validateServer({ name, target, args: [], enabled: true });
  const headers: [string, unknown][] = Object.entries(auth.headers ?? {});
  if (auth.bearer) headers.push(['Authorization', 'Bearer ' + String(auth.bearer)]);
  const seen = new Set<string>();
  const valid: [string, string][] = [];
  for (const [key, value] of headers) {
    if (!/^[a-zA-Z0-9_-]+$/.test(key) || /^(host|content-length|transfer-encoding|connection)$/i.test(key)
      || seen.has(key.toLowerCase()) || typeof value !== 'string' || /[\x00-\x1f\x7f]/.test(value)) throw new Error('Header tidak valid atau ganda.');
    seen.add(key.toLowerCase());
    valid.push([key, value]);
  }
  const query = Object.entries(auth.query ?? {}).map(([key, value]): [string, string] => [key, String(value)]);
  return { ...server, headers: Object.fromEntries(valid), query: new URLSearchParams(query).toString() };
}

/** Normalizes a stored auth value; anything that is not a record means no auth. */
export function authOf(value: unknown): HttpAuth {
  if (!isRecord(value)) return {};
  const { headers, query, bearer } = value;
  return {
    headers: isRecord(headers) ? headers : undefined,
    query: isRecord(query) ? query : undefined,
    bearer,
  };
}

const BUNDLE_PREFIX = 'mcpb:';
export const INSTALL_DIR = /^\d[0-9A-Za-z.+-]{0,63}-[0-9a-f]{8}$/;

/** Read an installed-package entry. Its target stays the same across versions, so trust and switches survive an update. */
function bundleServer(name: string, value: unknown): HttpServer {
  validateServer({ name, target: '/', args: [], enabled: true });
  const version = str(field(value, 'version')), dir = str(field(value, 'dir')), source = str(field(value, 'source'));
  if (!version || version.length > 64 || !INSTALL_DIR.test(dir) || dir.includes('..')) throw new Error(`Paket MCP ${name} di mcp.json tidak valid.`);
  return {
    name, target: BUNDLE_PREFIX + name, args: [], enabled: true, headers: {}, query: '',
    bundle: { version, dir, source: source.slice(0, 255) },
  };
}

/** Settings key shared by trust, switches and configuration of one connector. */
export const connectorKey = (keyBase: string, name: string, target: string): string => JSON.stringify([keyBase, 'MCP', name, target]);

export async function mcpStore(platform: Platform, base: string): Promise<McpStore> {
  const fs = platform.fs;
  const path = base + '/mcp.json';
  async function read(create = false): Promise<string | null> {
    const parent = base.slice(0, base.lastIndexOf('/'));
    const name = base.slice(base.lastIndexOf('/') + 1);
    const entry = await fs.exists(parent) ? (await fs.list(parent)).find(f => f.name === name) : null;
    if (!entry && !create) return null;
    if (!entry) await fs.mkdirp(base);
    if (entry?.isSymbolicLink || await realPath(platform, base) !== base) throw new Error('Folder MCP tidak aman.');
    const file = (await fs.list(base)).find(f => f.name === 'mcp.json');
    if (!file) return null;
    if (!file.isFile || file.isSymbolicLink) throw new Error('File MCP tidak aman.');
    const data = await readBoundedFile(platform, path, 131072);
    if (data.truncated) throw new Error('File MCP terlalu besar.');
    return decodeFileText(data.base64);
  }
  const before = await read();
  let doc: Loose;
  let mcpServers: Loose;
  try {
    const parsed: unknown = JSON.parse(before ?? '{"mcpServers":{}}');
    const declared = field(parsed, 'mcpServers');
    if (!isRecord(parsed) || !isRecord(declared)) throw new Error();
    doc = parsed;
    mcpServers = declared;
  } catch { throw new Error('Format mcp.json tidak valid.'); }
  return {
    items: Object.entries(mcpServers).map(([name, item]) => field(item, 'type') === 'mcpb'
      ? bundleServer(name, item) : httpServer(name, str(field(item, 'url')))),
    async save(name, source) {
      if (typeof source === 'string' && source) mcpServers[name] = { type: 'http', url: httpServer(name, source).target };
      else if (source) mcpServers[name] = { type: 'mcpb', ...bundleServer(name, source).bundle };
      else delete mcpServers[name];
      const data = JSON.stringify(doc, null, 2);
      if (new TextEncoder().encode(data).length > 131072) throw new Error('File MCP terlalu besar.');
      if (await read(true) !== before) throw new Error('MCP berubah. Muat ulang.');
      const tmp = base + '/.mcp-' + crypto.randomUUID();
      await fs.writeText(tmp, data);
      try {
        if (await read() !== before) throw new Error('MCP berubah. Muat ulang.');
        await fs.rename(tmp, path);
      } catch (error) {
        await fs.trash(tmp).catch(() => {});
        throw error;
      }
    },
  };
}
