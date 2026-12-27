import { expect, test } from 'bun:test';
import { createNodePlatform } from '../../src/platform/node.js';
import { createRelaySessions, PEER, serveRelaySessions, type Relay } from '../../src/platform/relay-sessions.js';
import { createSessionHost } from '../../src/platform/session-host.js';
import type { SessionHandle } from '../../src/platform/sessions.js';
import { withFixtureCurl } from '../fixtures/mcp-apps/http.js';

type Page = 'main' | 'sessions';

/** Same rules as src-tauri/src/relay.rs: one listener per page, PEER on both sides once they are connected. */
function memoryRelay() {
  const pages = new Map<Page, (messages: string[]) => void>();
  const other = (page: Page): Page => page === 'main' ? 'sessions' : 'main';
  const deliver = (page: Page, messages: string[]) => {
    const listener = pages.get(page);
    setTimeout(() => { if (pages.get(page) === listener) listener?.(messages); }, 1);
  };
  const connect = (page: Page): Relay => ({
    async listen(onMessages) {
      pages.set(page, onMessages);
      if (pages.has(other(page))) {
        deliver(other(page), [PEER]);
        deliver(page, [PEER]);
      }
    },
    async send(messages) {
      if (!pages.has(other(page))) throw new Error('not connected');
      deliver(other(page), messages);
    },
  });
  return { connect, disconnect: (page: Page) => pages.delete(page) };
}

async function until(check: () => unknown, label: string) {
  for (let i = 0; i < 300; i += 1) {
    if (check()) return;
    await Bun.sleep(10);
  }
  throw new Error(`timeout: ${label}`);
}

function collect(handle: SessionHandle) {
  const state = { text: '', seqs: [] as number[], exit: undefined as number | null | undefined, error: '' };
  handle.onOutput('stdout', (chunk, seq) => { state.text += chunk; state.seqs.push(seq); });
  handle.onExit(code => { state.exit = code; });
  handle.onError(error => { state.error = (error as { code?: string }).code ?? error.message; });
  return state;
}

const echo = ['-c', 'echo ready; while read line; do echo "got $line"; done; echo end'];

test('a turn keeps running while the UI page reloads and replays without loss or duplicates', async () => {
  const relay = memoryRelay();
  const host = createSessionHost({ platform: createNodePlatform() });
  try {
    // The UI may ask before the session page is up.
    const { sessions: first } = createRelaySessions(relay.connect('main'));
    const run = first.start('turn-1', '/bin/sh', echo);
    const before = collect(run);
    await serveRelaySessions(relay.connect('sessions'), host);
    await until(() => before.text === 'ready\n', 'first output');
    await run.write('one\n');
    await until(() => before.text.includes('got one'), 'reply');

    relay.disconnect('main');
    const { sessions: second } = createRelaySessions(relay.connect('main'));
    expect(await second.list()).toMatchObject([{ id: 'turn-1', state: 'running' }]);
    const replay = second.attach('turn-1');
    const after = collect(replay);
    await replay.write('two\n');
    await replay.end();
    await until(() => after.exit !== undefined, 'exit');
    expect(after).toMatchObject({ text: 'ready\ngot one\ngot two\nend\n', exit: 0, error: '' });
    expect(new Set(after.seqs).size).toBe(after.seqs.length);
    expect(before.text).toBe('ready\ngot one\n');
  } finally {
    host.dispose();
  }
});

test('writes that are not awaited arrive in order', async () => {
  const relay = memoryRelay();
  const host = createSessionHost({ platform: createNodePlatform() });
  try {
    await serveRelaySessions(relay.connect('sessions'), host);
    const handle = createRelaySessions(relay.connect('main')).sessions.start('turn-1', '/bin/cat', []);
    const output = collect(handle);
    const lines = Array.from({ length: 300 }, (_, index) => `${index}\n`);
    await Promise.all([...lines.map(line => handle.write(line)), handle.end()]);
    await until(() => output.exit !== undefined, 'exit');
    expect(output.text).toBe(lines.join(''));
  } finally {
    host.dispose();
  }
});

test('a restarted session page ends open handles with an error, and new turns work', async () => {
  const relay = memoryRelay();
  const old = createSessionHost({ platform: createNodePlatform() });
  const fresh = createSessionHost({ platform: createNodePlatform() });
  try {
    await serveRelaySessions(relay.connect('sessions'), old);
    const { sessions } = createRelaySessions(relay.connect('main'));
    const lost = collect(sessions.start('turn-1', '/bin/sh', echo));
    await until(() => lost.text === 'ready\n', 'first output');

    relay.disconnect('sessions');
    await serveRelaySessions(relay.connect('sessions'), fresh);
    await until(() => lost.error, 'connection error');
    expect(lost.error).toBe('ECONNRESET');
    expect(await sessions.status('turn-1')).toMatchObject({ state: 'missing' });
    const next = collect(sessions.start('turn-2', '/bin/echo', ['ok']));
    await until(() => next.exit !== undefined, 'exit');
    expect(next.text).toBe('ok\n');
  } finally {
    old.dispose();
    fresh.dispose();
  }
});

test('requests fail instead of waiting forever when the session page never starts', async () => {
  const { sessions } = createRelaySessions(memoryRelay().connect('main'), { timeout: 20 });
  await expect(sessions.list()).rejects.toMatchObject({ code: 'ECONNRESET' });
});

test('the MCP client reaches the hub of the session host and keeps its own errors', async () => {
  const relay = memoryRelay();
  const host = createSessionHost({ platform: createNodePlatform() });
  try {
    await serveRelaySessions(relay.connect('sessions'), host);
    const { mcp } = createRelaySessions(relay.connect('main'));
    const server = { name: 'uji', target: process.execPath, args: [`${import.meta.dir}/../fixtures/mcp-apps/stdio.ts`], enabled: true };
    const scope = { owner: 'chat', cwd: process.cwd() };
    const opened = await mcp.open({ ...scope, server: { ...server, connectorId: 'project' } });
    const other = await mcp.open({ ...scope, server: { ...server, connectorId: 'global' } });
    expect(opened.tools.map(tool => tool.name)).toContain('filter_rows');
    expect(await mcp.call(opened.session, 'filter_rows', { filter: 'zzz' }, 'app')).toMatchObject({ structuredContent: { rows: [] } });
    await expect(mcp.call(opened.session, 'filter_rows', {}, 'other' as 'app')).rejects.toMatchObject({ code: 'EINVAL' });
    await mcp.revoke('uji', null, null, 'project');
    await expect(mcp.call(opened.session, 'filter_rows', {}, 'app')).rejects.toMatchObject({ code: 'CLOSED' });
    expect(await mcp.touch(other.session)).toBe(true);
  } finally { host.dispose(); }
});

test('the session host forwards connector HTTP authentication', async () => {
  const fixture = withFixtureCurl(createNodePlatform(), { token: 'fixture-token', query: 'Tim A' });
  const relay = memoryRelay();
  const host = createSessionHost({ platform: fixture.platform });
  try {
    await serveRelaySessions(relay.connect('sessions'), host);
    const { mcp } = createRelaySessions(relay.connect('main'));
    const server = { name: 'uji', target: fixture.url, args: [], enabled: true, query: 'project=Tim+A',
      headers: { Authorization: 'Bearer fixture-token' } };
    const opened = await mcp.open({ owner: 'chat', cwd: process.cwd(), server });
    expect(opened.tools.map(tool => tool.name)).toContain('show_rows');
    await mcp.close(opened.session);
  } finally {
    host.dispose();
  }
});
