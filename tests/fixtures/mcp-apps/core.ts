// Shared behaviour of the local MCP Apps test server. Three fictitious rows, no real data or network.
import { appendFileSync } from 'node:fs';
import { tableHtml } from './table-html.js';

type Json = Record<string, unknown>;

export const TABLE_URI = 'ui://stasiun-test/table';
const rows = [
  { id: 1, name: 'Kopi Fiktif', city: 'Bandung' },
  { id: 2, name: 'Teh Rekaan', city: 'Solo' },
  { id: 3, name: 'Susu Contoh', city: 'Bandung' },
];
const input = { type: 'object', properties: {
  filter: { type: 'string', title: 'Saring', description: 'Teks nama atau kota' },
  id: { type: 'string', title: 'ID uji', description: 'ID untuk penghitung panggilan' },
} };
export const tools = [
  { name: 'show_rows', description: 'Show the three test rows in an interactive table.', inputSchema: input,
    annotations: { readOnlyHint: true }, _meta: { ui: { resourceUri: TABLE_URI } } },
  { name: 'filter_rows', description: 'Filter rows from the table view.', inputSchema: input,
    annotations: { readOnlyHint: true }, _meta: { ui: { resourceUri: TABLE_URI, visibility: ['app'] } } },
  { name: 'plain_text', description: 'Return plain text without a view.', inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true } },
  { name: 'call_count', description: 'Return how often each test ID was called.', annotations: { readOnlyHint: true },
    inputSchema: { type: 'object', properties: { id: { type: 'string' } } }, _meta: { ui: { visibility: ['model'] } } },
];

/** One server state; `log` receives one line per executed tools/call. */
export function createTestServer({ log = process.env.MCP_TEST_LOG, slowMs = Number(process.env.MCP_TEST_SLOW_MS ?? 0) } = {}) {
  const counts: Record<string, number> = {};
  const received: Json[] = [];

  function callTool(params: Json) {
    const args = (params.arguments ?? {}) as Json;
    const id = String(args.id ?? 'default');
    if (params.name === 'call_count') {
      return { content: [{ type: 'text', text: JSON.stringify(counts) }], structuredContent: { counts } };
    }
    counts[id] = (counts[id] ?? 0) + 1;
    if (log) appendFileSync(log, JSON.stringify({ tool: params.name, id, meta: params._meta ?? null }) + '\n');
    if (params.name === 'plain_text') return { content: [{ type: 'text', text: 'Teks biasa dari server uji.' }] };
    const filter = String(args.filter ?? '').toLowerCase();
    const found = rows.filter(row => (row.name + ' ' + row.city).toLowerCase().includes(filter));
    return {
      content: [{ type: 'text', text: found.map(row => `${row.id}. ${row.name}, ${row.city}`).join('\n') || 'Tidak ada baris.' }],
      structuredContent: { rows: found, filter: args.filter ?? '', count: counts[id] },
    };
  }

  function result(method: string, params: Json): Json | null {
    switch (method) {
      case 'initialize': return { protocolVersion: params.protocolVersion === '2025-06-18' ? '2025-06-18' : '2025-11-25',
        capabilities: { tools: {}, resources: {} }, serverInfo: { name: 'stasiun-test', version: '1.0.0' } };
      case 'ping': return {};
      // Two tools per page, so clients must follow the cursor.
      case 'tools/list': return params.cursor === 'page-2' ? { tools: tools.slice(2) } : { tools: tools.slice(0, 2), nextCursor: 'page-2' };
      case 'resources/list': return { resources: [{ uri: TABLE_URI, name: 'Tabel uji', mimeType: 'text/html;profile=mcp-app' }] };
      case 'resources/read': return params.uri === TABLE_URI
        ? { contents: [{ uri: TABLE_URI, mimeType: 'text/html;profile=mcp-app', text: tableHtml, _meta: { ui: { prefersBorder: true } } }] } : null;
      case 'tools/call': return tools.some(tool => tool.name === params.name) ? callTool(params) : null;
      default: return null;
    }
  }

  return {
    counts,
    received,
    async handle(message: Json): Promise<Json | null> {
      received.push(message);
      if (message.id === undefined) return null;
      if (slowMs && message.method === 'tools/call') await new Promise(resolve => setTimeout(resolve, slowMs));
      const value = result(String(message.method), (message.params ?? {}) as Json);
      return { jsonrpc: '2.0', id: message.id, ...(value ? { result: value } : { error: { code: -32601, message: 'Tidak dikenal' } }) };
    },
  };
}
