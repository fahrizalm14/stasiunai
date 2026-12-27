// MCP Streamable HTTP transport over curl. Redirects are never followed, so credentials stay on the
// configured origin, and the URL, headers and session ID go through stdin instead of argv.
import type { Platform } from '../../platform/contract.js';
import type { Loose } from '../untrusted.js';
import {
  isReply, LATEST_PROTOCOL, McpError, MESSAGE_LIMIT, type McpTransport, parseMessage, type RpcMessage, sseReader,
} from './protocol.js';

export interface HttpServer {
  url: string;
  headers: Record<string, string>;
}

interface Reply {
  status: number;
  session?: string;
  message?: Loose;
}

const cancelled = () => new McpError('CANCELLED', 'Permintaan MCP dibatalkan.');

export function httpTransport(platform: Platform, server: HttpServer, cwd: string, maxSeconds: number): McpTransport {
  let session: string | undefined;
  let version = LATEST_PROTOCOL;
  let failure: McpError | null = null;
  const active = new Set<() => void>();
  const notifications = new Set<(message: Loose) => void>();
  const closers = new Set<(error: McpError) => void>();

  function request(message: RpcMessage | null, signal?: AbortSignal): Promise<Reply> {
    const args = ['-q', '--silent', '--include', '--no-buffer', '--suppress-connect-headers', '--globoff',
      '--max-time', String(maxSeconds), '--proto', '=http,https', '--config', '-'];
    const headers: [string, string][] = [
      ...Object.entries(server.headers),
      ['Content-Type', 'application/json'], ['Accept', 'application/json, text/event-stream'], ['Expect', ''],
    ];
    if (session) headers.push(['Mcp-Session-Id', session]);
    if (message?.method !== 'initialize') headers.push(['MCP-Protocol-Version', version]);
    const input = [
      'url = ' + JSON.stringify(server.url),
      ...headers.map(([key, value]) => 'header = ' + JSON.stringify(key + ':' + (value ? ' ' + value : ''))),
      ...(message ? ['data-binary = ' + JSON.stringify(JSON.stringify(message))] : ['request = "DELETE"']),
    ].join('\n') + '\n';

    return new Promise<Reply>((resolve, reject) => {
      const handle = platform.proc.spawn('/usr/bin/curl', args, { cwd });
      const sse = sseReader();
      let head = '';
      let body = '';
      let size = 0;
      let reply: Reply | null = null;
      let stream = false;
      let settled = false;
      function finish(error: McpError | null, value?: Reply) {
        if (settled) return;
        settled = true;
        active.delete(stop);
        signal?.removeEventListener('abort', abort);
        void handle.kill('SIGTERM').catch(() => {});
        if (error) reject(error);
        else resolve(value ?? { status: 0 });
      }
      const stop = () => finish(new McpError('CLOSED', 'Sesi MCP ditutup.'));
      const abort = () => finish(cancelled());
      active.add(stop);
      signal?.addEventListener('abort', abort, { once: true });

      function accept(text: string) {
        const record = parseMessage(text);
        if (!record || !reply) return;
        if (message?.id !== undefined && isReply(record, message.id)) finish(null, { ...reply, message: record });
        else if (typeof record.method === 'string' && record.id === undefined) for (const listener of notifications) listener(record);
      }
      function consume(text: string) {
        if (!reply) {
          head += text;
          const end = /\r?\n\r?\n/.exec(head);
          if (!end) return;
          const headersText = head.slice(0, end.index);
          text = head.slice(end.index + end[0].length);
          const status = Number(/^HTTP\/\S+ (\d{3})/.exec(headersText)?.[1] ?? 0);
          head = '';
          // Informational responses precede the real one.
          if (status >= 100 && status < 200) return consume(text);
          reply = { status, session: /^mcp-session-id:[ \t]*([!-~]{1,512})[ \t]*\r?$/im.exec(headersText)?.[1] };
          stream = /^content-type:[ \t]*text\/event-stream/im.test(headersText);
          if (status < 200 || status >= 300 || message?.id === undefined) return finish(null, reply);
        }
        if (stream) sse.push(text).forEach(accept);
        else body += text;
      }
      handle.onOutput('stderr', () => {});
      handle.onOutput('stdout', chunk => {
        if (settled) return;
        size += chunk.length;
        if (size > MESSAGE_LIMIT) return finish(new McpError('PROTOCOL', 'Jawaban server MCP terlalu besar.'));
        consume(chunk);
      });
      handle.onError(() => finish(new McpError('HTTP', 'Koneksi ke server MCP gagal.')));
      handle.onExit(code => {
        if (settled) return;
        if (!stream && reply && code === 0) accept(body);
        if (settled) return;
        if (code === 28) finish(new McpError('TIMEOUT', 'Server MCP terlalu lama menjawab.'));
        else if (reply) finish(new McpError('TRUNCATED', 'Jawaban server MCP terputus sebelum selesai.'));
        else finish(new McpError('HTTP', 'Koneksi ke server MCP gagal.'));
      });
      if (signal?.aborted) return abort();
      handle.write(input).then(() => handle.end()).catch(() => finish(new McpError('HTTP', 'Koneksi ke server MCP gagal.')));
    });
  }

  return {
    async send(message, signal) {
      if (failure) throw failure;
      const usedSession = session;
      const reply = await request(message, signal);
      if (reply.status === 404 && usedSession) {
        if (session === usedSession) session = undefined;
        throw new McpError('SESSION_EXPIRED', 'Sesi MCP kedaluwarsa.');
      }
      if (reply.status === 401 || reply.status === 403) throw new McpError('HTTP', 'Server MCP menolak autentikasi atau izin.');
      if (reply.status >= 300 && reply.status < 400) throw new McpError('HTTP', 'Server MCP mengalihkan ke alamat lain. Pengalihan ditolak.');
      if (reply.status < 200 || reply.status >= 300) throw new McpError('HTTP', `Server MCP menjawab dengan status ${reply.status}.`);
      if (message.method === 'initialize') session = reply.session;
      return reply.message;
    },
    setVersion(value) { version = value; },
    onNotification: listener => { notifications.add(listener); },
    onClose: listener => { if (failure) listener(failure); else closers.add(listener); },
    close() {
      if (failure) return;
      failure = new McpError('CLOSED', 'Sesi MCP ditutup.');
      for (const stop of [...active]) stop();
      if (session) void request(null).catch(() => {});
      for (const listener of closers) listener(failure);
    },
  };
}
