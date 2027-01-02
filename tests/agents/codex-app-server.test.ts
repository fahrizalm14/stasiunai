import { expect, test } from 'bun:test';
import { mockPlatform } from '../platform/mock.js';
import * as codex from '../../src/core/agents/codex.js';
import type { AgentOptions } from '../../src/core/agents/common.js';
import { interactiveProtocol } from '../../src/core/agents/interactive-protocols.js';
import { useAppServer } from '../../src/core/agents/interactive-process.js';
import type { AgentEvent, StepEvent } from '../../src/core/types.js';
import { createNodePlatform } from '../../src/platform/node.js';
import { must } from '../platform/mock.js';

interface SentMessage {
  id?: number | string;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
}

const isStep = (event: AgentEvent): event is StepEvent => event.type === 'step';

function openClient(options: Partial<AgentOptions> & { serverNames?: string[] } = {}, config: Record<string, unknown> = {}) {
  const sent: SentMessage[] = [];
  const events: AgentEvent[] = [];
  const finished: Array<[AgentEvent | null, boolean]> = [];
  const client = interactiveProtocol({ agent: 'codex', cwd: '/w', prompt: 'x', permission: 'edit', ...options },
    data => sent.push(data as SentMessage), event => events.push(event), (event, hold = false) => { finished.push([event, hold]); if (event) events.push(event); });
  client.start();
  client.receive({ id: 'init', result: {} });
  client.receive({ id: 'settings', result: { config } });
  client.receive({ id: 'open', result: { thread: { id: options.sessionId ?? 's' } } });
  client.receive({ id: 'run', result: { turn: { id: 't' } } });
  const notify = (method: string, params: Record<string, unknown> = {}, threadId = 's', turnId = 't') =>
    client.receive({ method, params: { threadId, turnId, ...params } });
  const find = (method: string) => must(sent.find(message => message.method === method)?.params, method);
  return { client, sent, events, finished, notify, find, steps: (key: string) => events.filter(isStep).filter(event => event.key === key) };
}
const command = { id: 'c', type: 'commandExecution', command: 'sleep 9' };

test('a command that outlives the reply is marked before done and holds the process until it ends', () => {
  const { notify, events, finished, steps } = openClient();
  notify('item/started', { item: command });
  notify('turn/completed', { turn: { id: 't', status: 'completed' } });
  expect(steps('c').map(event => [event.state, event.background])).toEqual([['running', undefined], ['running', true]]);
  expect(events.at(-1)).toEqual({ type: 'done', status: 'success' });
  expect(finished).toEqual([[{ type: 'done', status: 'success' }, true]]);
  notify('item/agentMessage/delta', { itemId: 'late', delta: 'x' });
  notify('item/completed', { item: { ...command, status: 'completed', aggregatedOutput: 'BGDONE' } });
  expect(steps('c').at(-1)).toMatchObject({ state: 'done', background: true, detail: 'BGDONE' });
  expect(finished.at(-1)).toEqual([null, false]);
  expect(events.some(event => event.type === 'text')).toBe(false);
});

test('a command that ends during the turn stays an ordinary step', () => {
  const { notify, finished, steps } = openClient();
  notify('item/started', { item: command });
  notify('item/started', { item: { id: 'm', type: 'agentMessage' } });
  notify('item/completed', { item: { ...command, status: 'completed' } });
  notify('turn/completed', { turn: { id: 't', status: 'completed' } });
  expect(steps('c').every(event => !event.background)).toBe(true);
  expect(finished).toEqual([[{ type: 'done', status: 'success' }, false]]);
});

test('a subagent keeps one row, shows its answer, and gets a new row when it runs again', () => {
  const { notify, finished, steps, events } = openClient();
  notify('item/completed', { item: { id: 'a1', type: 'subAgentActivity', kind: 'started', agentThreadId: 'sub', agentPath: '/root/hitung' } });
  notify('turn/completed', { turn: { id: 't', status: 'completed' } });
  expect(finished.at(-1)?.[1]).toBe(true);
  notify('turn/started', { turn: { id: 'st' } }, 'sub', 'st');
  notify('item/completed', { item: { id: 'm', type: 'agentMessage', text: '42' } }, 'sub', 'st');
  notify('turn/completed', { turn: { id: 'st', status: 'completed' } }, 'sub', 'st');
  notify('item/completed', { item: { id: 'a2', type: 'subAgentActivity', kind: 'completed', agentThreadId: 'sub' } });
  expect(steps('subagent:sub').map(event => [event.state, event.detail])).toEqual([['running', '/root/hitung'], ['done', '42']]);
  expect(finished.at(-1)).toEqual([null, false]);
  notify('turn/started', { turn: { id: 'st2' } }, 'sub', 'st2');
  expect(steps('subagent:sub:2')).toHaveLength(1);
  notify('turn/completed', { turn: { id: 'x', status: 'completed' } }, 'unknown', 'x');
  expect(events.filter(isStep).some(event => String(event.key).includes('unknown'))).toBe(false);
});

test('Auto matches the exec sandbox and asks only about guarded commands; Tanya keeps asking', () => {
  // `never` rejects `rm -f` silently; only a sandboxed turn has a sandbox to leave.
  const guarded = { granular: { sandbox_approval: false, rules: true, mcp_elicitations: false } };
  const auto = openClient();
  expect(auto.find('initialize').capabilities).toEqual({ experimentalApi: true });
  expect(auto.find('turn/start').approvalPolicy).toEqual(guarded);
  expect(auto.find('thread/start')).toMatchObject({ approvalPolicy: guarded, sandbox: 'danger-full-access' });
  expect(auto.find('turn/start').sandboxPolicy).toEqual({ type: 'dangerFullAccess' });
  const worktree = openClient({ protectWrites: true, artifactOutput: '/out' });
  const escalating = { granular: { ...guarded.granular, sandbox_approval: true } };
  expect(worktree.find('turn/start').approvalPolicy).toEqual(escalating);
  expect(worktree.find('thread/start')).toMatchObject({ approvalPolicy: escalating, sandbox: 'workspace-write' });
  expect(worktree.find('turn/start').sandboxPolicy).toEqual({ type: 'workspaceWrite', writableRoots: ['/w', '/out'], networkAccess: true });
  worktree.notify('item/completed', { item: { id: 'f', type: 'fileChange', status: 'failed', changes: [{ path: '/lain/a.js' }] } });
  expect(worktree.events.find(event => event.type === 'denied')).toMatchObject({ path: '/lain/a.js', write: true });
  expect(openClient({ permission: 'ask' }).find('thread/start')).toMatchObject({ approvalPolicy: 'on-request', sandbox: 'workspace-write' });
  expect(openClient({ permission: 'ask' }).find('turn/start').sandboxPolicy)
    .toEqual({ type: 'workspaceWrite', writableRoots: ['/w'], networkAccess: false });
});

test('Auto approves in-scope Codex requests automatically, while Tanya and outside targets ask with sandboxExit', () => {
  const autoWt = openClient({ protectWrites: true });
  autoWt.client.receive({ id: 7, method: 'item/commandExecution/requestApproval', params: { threadId: 's', turnId: 't', itemId: 'c', command: 'git push', cwd: '/w' } });
  expect(autoWt.events.find(event => event.type === 'approval')).toBeUndefined();
  expect(autoWt.sent.at(-1)).toEqual({ id: 7, result: { decision: 'accept' } });

  autoWt.client.receive({ id: 8, method: 'item/commandExecution/requestApproval', params: { threadId: 's', turnId: 't', itemId: 'c2', command: 'git -C /lain push', cwd: '/w' } });
  expect(autoWt.events.find(event => event.type === 'approval')).toMatchObject({ tool: 'Perintah Codex', sandboxExit: { command: 'git -C /lain push', cwd: '/w' } });

  const askWt = openClient({ permission: 'ask', protectWrites: true });
  askWt.client.receive({ id: 9, method: 'item/commandExecution/requestApproval', params: { threadId: 's', turnId: 't', itemId: 'c', command: 'git push', cwd: '/w' } });
  expect(askWt.events.find(event => event.type === 'approval')).toMatchObject({ tool: 'Perintah Codex', sandboxExit: { command: 'git push', cwd: '/w' } });
});

test('only servers chosen in the app stay enabled, also on resume', () => {
  const config = { mcp_servers: { pribadi: { http_headers: { Authorization: 'rahasia' } }, dipilih: {} } };
  const { find, events } = openClient({ sessionId: 's', serverNames: ['dipilih'] }, config);
  expect(find('thread/resume').config).toEqual({ 'mcp_servers.pribadi.enabled': false });
  expect(openClient({ serverNames: ['dipilih'] }, { mcp_servers: { dipilih: {} } }).find('thread/start').config).toBeUndefined();
  expect(JSON.stringify([find('thread/resume'), events])).not.toContain('rahasia');
});

test('a failed turn keeps the usage-limit signal', () => {
  const { notify, events } = openClient();
  notify('turn/completed', { turn: { id: 't', status: 'failed', error: { message: 'Limit reached', codexErrorInfo: 'usageLimitExceeded' } } });
  expect(events.some(event => event.type === 'limit')).toBe(true);
  expect(events.at(-1)).toEqual({ type: 'done', status: 'error' });
});

test('app-server serves Auto and Tanya chats only', () => {
  const node = mockPlatform({ kind: 'node' });
  const base: AgentOptions = { cwd: '/w', prompt: 'x', permission: 'edit' };
  expect(useAppServer(base, node)).toBe(true);
  expect(useAppServer({ ...base, permission: 'ask', onApproval() {} }, node)).toBeTruthy();
  const cases: Array<Partial<AgentOptions>> = [{ minimal: true }, { sideChat: true }, { permission: 'read-only' }, { permission: 'ask' }];
  for (const flags of cases) {
    expect(useAppServer({ ...base, ...flags }, node)).toBeFalsy();
  }
  expect(useAppServer(base, mockPlatform({ kind: 'fake' }))).toBe(false);
  expect(codex.buildServerArgs(base)).toEqual(expect.arrayContaining(['plugins', 'hooks', 'apps', 'notify=[]', 'approval_policy="never"']));
  const mcpServers = [{ name: 'catatan', target: '/bin/catatan', args: [], enabled: true }];
  const approve = 'mcp_servers.catatan.default_tools_approval_mode="approve"';
  expect(codex.buildServerArgs({ ...base, mcpServers })).toContain(approve);
  expect(codex.buildServerArgs({ ...base, permission: 'ask', onApproval() {}, mcpServers })).not.toContain(approve);
});

// A child process that finishes its reply first and its command later.
const fixture = `
const send = msg => console.log(JSON.stringify(msg));
const base = {threadId:'s',turnId:'t'};
const item = {id:'c',type:'commandExecution',command:'sleep'};
for await (const line of console) {
  if (!line.trim()) continue;
  const { id, method } = JSON.parse(line);
  if (method === 'initialize' || method === 'config/read') send({id,result:{}});
  if (method === 'thread/start' || method === 'thread/resume') send({id,result:{thread:{id:'s'}}});
  if (method === 'turn/interrupt') { send({id,result:{}}); send({method:'turn/completed',params:{threadId:'s',turn:{id:'t',status:'interrupted'}}}); }
  if (method === 'turn/start') {
    send({id,result:{turn:{id:'t'}}});
    send({method:'item/started',params:{...base,item}});
    if (!process.argv.includes('hang')) {
      send({method:'turn/completed',params:{threadId:'s',turn:{id:'t',status:'completed'}}});
      if (process.argv.includes('hold')) continue;
      if (!process.argv.includes('die')) setTimeout(() => send({method:'item/completed',params:{...base,item:{...item,status:'completed'}}}), 200);
      else setTimeout(() => process.exit(1), 200);
    }
  }
}
`;
function run(mode: string, extra: Partial<AgentOptions> = {}) {
  const platform = createNodePlatform();
  const spawn = platform.proc.spawn;
  // The spawned process is a fixture, so the test must not depend on an installed CLI.
  platform.fs.exists = async () => true;
  let exited!: (result: [number | null, string | null]) => void;
  const exit = new Promise<[number | null, string | null]>(resolve => { exited = resolve; });
  platform.proc.spawn = (_cmd, _args, opts) => {
    const handle = spawn(process.execPath, ['-e', fixture, mode], opts);
    handle.onExit((code, signal) => exited([code, signal]));
    return handle;
  };
  const late: AgentEvent[] = [];
  return { late, exit, stream: codex.run(platform, { cwd: process.cwd(), prompt: 'x', permission: 'edit',
    onBackgroundStep: event => late.push(event), ...extra }) };
}

test('Auto releases the reply, then reports the background command and closes the process', async () => {
  const { stream, late, exit } = run('ok');
  const events = await Array.fromAsync(stream);
  expect(events.at(-1)).toEqual({ type: 'done', status: 'success' });
  expect(late).toHaveLength(0);
  expect(await exit).toEqual([0, null]);
  expect(late.filter(isStep).map(event => [event.key, event.state])).toEqual([['c', 'done']]);
});

test('a process that dies while holding background work reports it as interrupted, not done', async () => {
  const { stream, late, exit } = run('die');
  const events = await Array.fromAsync(stream);
  await exit;
  await Bun.sleep(20);
  expect(events.filter(event => event.type === 'done')).toHaveLength(1);
  expect(late).toHaveLength(1);
  expect(late[0]).toMatchObject({ key: 'c', state: 'error', backgroundInterrupted: true });
});

test('a new turn on the same thread closes the held process first and says why', async () => {
  const first = run('hold');
  const events = await Array.fromAsync(first.stream);
  expect(events.at(-1)).toEqual({ type: 'done', status: 'success' });
  let firstClosed = false;
  void first.exit.then(() => { firstClosed = true; });
  for await (const event of run('ok', { sessionId: 's' }).stream) if (event.type === 'session') expect(firstClosed).toBe(true);
  expect(first.late).toHaveLength(1);
  expect(first.late[0]).toMatchObject({ key: 'c', state: 'error', detail: expect.stringContaining('pesan baru') });
});

test('Stop interrupts the turn over RPC instead of signalling Codex first', async () => {
  const controller = new AbortController();
  const { stream, exit } = run('hang', { signal: controller.signal });
  const events: AgentEvent[] = [];
  for await (const event of stream) {
    events.push(event);
    if (event.type === 'step' && event.key === 'c') controller.abort();
  }
  expect(events.at(-1)).toEqual({ type: 'done', status: 'stopped' });
  expect(events.some(event => event.type === 'error')).toBe(false);
  expect(await exit).toEqual([0, null]);
});
