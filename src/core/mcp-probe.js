// Probe a user-confirmed endpoint. Only initialize and tools/list are sent, never tools/call.
import { endpoint, validateServer } from './chat-extensions.js';

const protocolVersion = '2025-06-18';
const failure = () => new Error('Server MCP tidak menjawab dengan benar. Periksa alamat, program, dan izin.');
const limit = 1024 * 1024;

function stdio(platform, server, cwd) {
  const handle = platform.proc.spawn(server.target, server.args, { cwd });
  let buffer = '';
  let pending;
  let ended = false;
  function fail() {
    ended = true;
    pending?.reject(failure());
  }
  handle.onExit(fail);
  handle.onError(fail);
  handle.onOutput('stdout', chunk => {
    buffer += chunk;
    if (buffer.length > limit) return fail();
    const lines = buffer.split('\n');
    buffer = lines.pop();
    for (const line of lines) {
      if (!line.trim()) continue;
      let data;
      try { data = JSON.parse(line); } catch { return fail(); }
      if (pending && data?.id === pending.id && !data.method) pending.resolve(data);
    }
  });
  return {
    send(message) {
      if (ended) throw failure();
      const line = JSON.stringify(message) + '\n';
      if (!message.id) return handle.write(line);
      return new Promise((resolve, reject) => {
        pending = { id: message.id, resolve, reject };
        void handle.write(line).catch(fail);
      }).finally(() => { pending = null; });
    },
    close() { fail(); void handle.kill('SIGTERM').catch(() => {}); },
  };
}

function http(platform, server, cwd) {
  let session;
  let version = protocolVersion;
  let closed = false;
  return {
    async send(message) {
      if (closed) throw failure();
      const args = ['-q', '--silent', '--fail', '--include', '--max-time', '8', '--max-filesize', String(limit),
        '--proto', '=http,https', '-H', 'Content-Type: application/json', '-H', 'Accept: application/json, text/event-stream'];
      const headersIn = Object.entries(server.headers);
      // Keep the authenticated URL and header values off the curl command line.
      let input = JSON.stringify(message);
      args.push('--globoff');
      if (headersIn.length || server.target.includes('?')) {
        args.push('--config', '-');
        input = [
          'url = ' + JSON.stringify(server.target),
          ...headersIn.map(([k, v]) => 'header = ' + JSON.stringify(k + ': ' + v)),
          'data-binary = ' + JSON.stringify(input),
        ].join('\n') + '\n';
      }
      if (session) args.push('-H', 'Mcp-Session-Id: ' + session);
      if (message.method !== 'initialize') args.push('-H', 'MCP-Protocol-Version: ' + version);
      if (!args.includes('--config')) args.push('--data-binary', '@-', '--', server.target);
      const result = await platform.proc.run('/usr/bin/curl', args, { cwd, input, timeout: 9500 });
      if (result.code !== 0 || result.truncated) throw failure();
      const [headers, ...parts] = result.stdout.split(/\r?\n\r?\n/);
      if (!/^HTTP\/\S+ 2\d\d/.test(headers)) throw failure();
      if (!message.id) return;
      const body = parts.join('\n\n');
      const lines = /content-type:\s*text\/event-stream/i.test(headers)
        ? body.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5)) : [body];
      for (const line of lines) {
        let data;
        try { data = JSON.parse(line); } catch { continue; }
        if (data?.id !== message.id || data.method) continue;
        if (message.method === 'initialize') {
          session = headers.match(/^mcp-session-id:[ \t]*([!-~]{1,512})\r?$/im)?.[1];
          if (/^\d{4}-\d\d-\d\d$/.test(data.result?.protocolVersion)) version = data.result.protocolVersion;
        }
        return data;
      }
      throw failure();
    },
    close() { closed = true; },
  };
}

/** @param {import('../platform/contract.js').Platform} platform */
export async function probeMcp(platform, config, cwd, { details = false } = {}) {
  const server = validateServer(config);
  if (!server.target.startsWith('/')) {
    const { url, headers } = endpoint(config);
    server.target = url;
    server.headers = headers;
  }
  const client = (server.target.startsWith('/') ? stdio : http)(platform, server, cwd);
  let timer;
  async function inspect() {
    let id = 0;
    const call = async (method, params) => {
      const reply = await client.send({ jsonrpc: '2.0', id: ++id, method, params });
      if (!reply?.result || reply.error) throw failure();
      return reply.result;
    };
    const init = await call('initialize', { protocolVersion, capabilities: {}, clientInfo: { name: 'StasiunAI', version: '1' } });
    if (!init.protocolVersion) throw failure();
    await client.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    const names = new Map();
    if (!init.capabilities?.tools) return [];
    let cursor;
    for (let page = 0; page < 10; page++) {
      const result = await call('tools/list', cursor ? { cursor } : {});
      if (!Array.isArray(result.tools)) throw failure();
      for (const tool of result.tools) {
        if (typeof tool?.name === 'string') names.set(tool.name.slice(0, 128),
          typeof tool.description === 'string' ? tool.description.slice(0, 512) : '');
      }
      cursor = result.nextCursor;
      if (!cursor) {
        const sorted = [...names.keys()].sort();
        return details ? sorted.map(name => ({ name, description: names.get(name) })) : sorted;
      }
      if (typeof cursor !== 'string' || cursor.length > 2048) throw failure();
    }
    throw new Error('Daftar alat melampaui batas 10 halaman.');
  }
  try {
    return await Promise.race([inspect(), new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('Waktu pemeriksaan MCP habis.')), 20000);
    })]);
  } finally {
    clearTimeout(timer);
    client.close();
  }
}
