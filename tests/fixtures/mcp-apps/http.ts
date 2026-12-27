// Streamable HTTP entry of the test server on a random loopback port. Run directly for manual checks.
import { createTestServer } from './core.js';
import type { Platform } from '../../../src/platform/contract.js';
import { mockProcessHandle } from '../../platform/mock.js';

export interface HttpFixtureOptions {
  sse?: boolean;
  token?: string;
  query?: string;
  log?: string;
  slowMs?: number;
  port?: number;
}

function httpFixture({ sse = false, token, query, ...options }: HttpFixtureOptions) {
  const server = createTestServer(options);
  const sessions = new Set<string>();
  const seen: { method: string; headers: Record<string, string> }[] = [];
  /** `truncate` cuts the next SSE reply; `redirect` answers the next request with a foreign location. */
  const fault: { truncate?: boolean; redirect?: string } = {};
  async function fetch(request: Request) {
    const headers = Object.fromEntries(request.headers);
    if (request.method === 'DELETE') {
      seen.push({ method: 'DELETE', headers });
      sessions.delete(headers['mcp-session-id']);
      return new Response(null, { status: 204 });
    }
    if (request.method !== 'POST') return new Response(null, { status: 405 });
    const message = await request.json() as Record<string, unknown>;
    seen.push({ method: String(message.method), headers });
    if (token && headers.authorization !== 'Bearer ' + token) return new Response(null, { status: 401 });
    if (query && new URL(request.url).searchParams.get('project') !== query) return new Response(null, { status: 403 });
    if (fault.redirect) return new Response(null, { status: 307, headers: { location: fault.redirect } });
    const extra: Record<string, string> = {};
    if (message.method === 'initialize') {
      const id = crypto.randomUUID();
      sessions.add(id);
      extra['mcp-session-id'] = id;
    } else if (!sessions.has(headers['mcp-session-id'])) return new Response(null, { status: 404 });
    const reply = await server.handle(message);
    if (!reply) return new Response(null, { status: 202 });
    const text = JSON.stringify(reply);
    if (!sse) return new Response(text, { headers: { ...extra, 'content-type': 'application/json' } });
    const body = fault.truncate ? 'data: ' + text.slice(0, 20)
      : `event: message\ndata: {"jsonrpc":"2.0","method":"notifications/message","params":{}}\n\nid: 1\ndata: ${text}\n\n`;
    return new Response(body, { headers: { ...extra, 'content-type': 'text/event-stream' } });
  }
  return { fetch, server, sessions, seen, fault };
}

export function startHttpFixture(options: HttpFixtureOptions = {}) {
  const fixture = httpFixture(options);
  const http = Bun.serve({ port: options.port ?? 0, hostname: '127.0.0.1', fetch: fixture.fetch });
  return { ...fixture, url: `http://127.0.0.1:${http.port}/mcp`, stop: () => http.stop(true) };
}

/** Exercise the HTTP codec and session without binding a port, by emulating curl for test requests. */
export function withFixtureCurl(platform: Platform, options: HttpFixtureOptions = {}) {
  const fixture = httpFixture(options);
  const url = 'https://mcp-fixture.test/mcp';
  const spawn: Platform['proc']['spawn'] = (command, args, opts) => {
    if (command !== '/usr/bin/curl') return platform.proc.spawn(command, args, opts);
    let input = '';
    let stopped = false;
    let output: ((data: string) => void) | undefined;
    let exit: ((code: number | null, signal: string | null) => void) | undefined;
    return mockProcessHandle({
      onOutput(channel, listener) { if (channel === 'stdout') output = listener; },
      onExit(listener) { exit = listener; },
      async write(data) { input += data; },
      async end() {
        const headers = new Headers();
        let address = '', body: string | undefined;
        for (const line of input.trimEnd().split('\n')) {
          const [key, json] = line.split(/ = (.*)/s);
          const value = JSON.parse(json) as string;
          if (key === 'url') address = value;
          if (key === 'data-binary') body = value;
          if (key === 'header') {
            const colon = value.indexOf(':');
            headers.append(value.slice(0, colon), value.slice(colon + 1).trimStart());
          }
        }
        if (new URL(address).origin !== new URL(url).origin) throw new Error('Unexpected fixture origin');
        const response = await fixture.fetch(new Request(address, { method: body === undefined ? 'DELETE' : 'POST', headers, body }));
        const text = await response.text();
        if (stopped) return;
        const lines = [`HTTP/1.1 ${response.status} Fixture`, ...[...response.headers].map(([key, value]) => `${key}: ${value}`)];
        output?.(lines.join('\r\n') + '\r\n\r\n' + text);
        exit?.(0, null);
      },
      async kill() { stopped = true; },
    });
  };
  return { platform: { ...platform, proc: { ...platform.proc, spawn } }, url, fixture };
}

if (import.meta.main) console.log(startHttpFixture({ port: Number(process.argv[2] ?? 0), log: process.env.MCP_TEST_LOG }).url);
