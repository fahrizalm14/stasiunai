import { expect, test } from 'bun:test';
import * as claude from '../../src/core/agents/claude.js';
import * as codex from '../../src/core/agents/codex.js';
import * as agy from '../../src/core/agents/agy.js';
import type { AgentEvent, AgentOptions, StepEvent } from '../../src/core/agents/common.js';
import type { CliRecord } from '../../src/core/agents/cli-data.js';
import { interactiveProtocol, type InteractiveOptions } from '../../src/core/agents/interactive-protocols.js';
import { withCodexContext } from '../../src/core/agents/codex-context.js';
import { canAsk } from '../../src/core/agents/interactive-process.js';
import { createNodePlatform } from '../../src/platform/node.js';
import { createBridgePlatform } from '../../src/platform/bridge.js';
import { startBridge } from '../../dev/bridge.js';
import { mockExecResult, mockPlatform, mockProcessHandle, must } from '../platform/mock.js';
import { memoryTransport } from './bridge-transport.js';

// Run only a fixture child. Its stdout deliberately contains history during ACP load.
const fixture = `
const send = msg => console.log(JSON.stringify(msg));
const emit = (method, params) => send({method, params});
for await (const line of console) {
  if (!line.trim()) continue;
  const { id, method, params, result } = JSON.parse(line);
  if (method === 'initialize') send({ id, result: { protocolVersion: 1 } });
  if (method === 'session/load') {
    emit('session/update', { sessionId:'s', update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'old'}} });
    send({id,result:{}});
  }
  if (method === 'session/prompt') {
    send({id:0,method:'session/request_permission',params:{sessionId:'s', toolCall:{title:'Run test',kind:'execute',rawInput:{command:'test'}},
      options:[{kind:'allow_always',optionId:'always'}, {kind:'reject_once',optionId:'no'}, {kind:'allow_once',optionId:'yes'}]}});
  }
  if (method === 'config/read') send({id,result:{config:{}}});
  if (method === 'thread/start' || method === 'thread/resume') {
    if (params.approvalPolicy !== 'on-request' || params.approvalsReviewer !== 'user' || params.sandbox !== 'workspace-write') process.exit(2);
    send({id,result:{thread:{id:'s'}}});
  }
  if (method === 'turn/start') {
    send({id,result:{turn:{id:'t'}}});
    const base = {threadId:'s',turnId:'t'};
    emit('turn/plan/updated',{...base,plan:[{step:'Test',status:'inProgress'}]});
    emit('item/started',{...base,item:{id:'c',type:'commandExecution',command:'ls'}});
    send({id:2,method:'item/commandExecution/requestApproval',params:{...base,itemId:'c',command:'ls'}});
  }
  if (id === 2 && result) {
    const base = {threadId:'s',turnId:'t'};
    emit('item/completed',{...base,item:{id:'c',type:'commandExecution',command:'ls',status:'completed'}});
    emit('item/started',{...base,item:{id:'a',type:'agentMessage',phase:'final_answer'}});
    emit('item/agentMessage/delta',{...base,itemId:'a',delta:result.decision});
    emit('item/completed',{...base,item:{id:'a',type:'agentMessage',text:result.decision}});
    emit('turn/completed',{threadId:'s',turn:{id:'t',status:'completed'}});
  }
  if (id === 0 && result) {
    emit('session/update',{sessionId:'s',update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:result.outcome.optionId}}});
    send({id:'run',result:{stopReason:'end_turn'}});
  }
}
`;

function localFixture() {
  const platform = createNodePlatform();
  const spawn = platform.proc.spawn;
  // The spawned process is a fixture, so the test must not depend on an installed CLI.
  platform.fs.exists = async () => true;
  const calls: string[][] = [];
  platform.proc.spawn = (_cmd, args, opts) => {
    calls.push(args);
    return spawn(process.execPath, ['-e', fixture], opts);
  };
  return { platform, calls };
}

for (const [agent, adapter] of [['codex', codex], ['agy', agy]] as const) {
  for (const allow of [true, false]) test(agent + ' answers once and streams the result, allow=' + allow, async () => {
    const { platform, calls } = localFixture();
    const state: { answer: ((id: string, allow: boolean, message?: string) => boolean) | null } = { answer: null };
    const events: AgentEvent[] = [];
    const options: AgentOptions = { cwd: process.cwd(), prompt: 'test', permission: 'ask', sessionId: 's', keepAlive: true,
      onApproval: fn => { state.answer = fn; } };
    for await (const event of adapter.run(platform, options)) {
      events.push(event);
      if (event.type === 'approval') {
        const answer = must(state.answer, 'approval responder');
        expect(answer(event.id, allow)).toBe(true);
        expect(answer(event.id, !allow)).toBe(false);
      }
    }
    expect(calls[0]).toContain(agent === 'agy' ? 'acp' : 'app-server');
    expect(calls[0]).toContain(agent === 'agy' ? 'AGY_CLI_AUTO_COMPACT_OVERRIDE=100000' : 'model_auto_compact_token_limit=100000');
    expect(events.filter(e => e.type === 'approval')).toHaveLength(1);
    expect(events.filter(e => e.type === 'text').map(e => e.delta).join('')).toBe(
      agent === 'agy' ? allow ? 'yes' : 'no' : allow ? 'accept' : 'decline');
    if (agent === 'codex') {
      expect(events.filter((e): e is StepEvent => e.type === 'step' && e.key === 'c').map(e => e.state)).toEqual(['running', 'done']);
      expect(events.find((e): e is StepEvent => e.type === 'step' && e.kind === 'plan')?.info?.todos?.[0]?.text).toBe('Test');
    }
    expect(events.at(-1)).toEqual({ type: 'done', status: 'success' });
    expect(state.answer).toBeNull();
  });

  test(agent + ' Stop cancels a pending approval', async () => {
    const { platform } = localFixture();
    const controller = new AbortController();
    const state: { answer: ((id: string, allow: boolean, message?: string) => boolean) | null } = { answer: null };
    const events: AgentEvent[] = [];
    for await (const event of adapter.run(platform, { permission:'ask', prompt:'test', sessionId:'s',
      cwd: process.cwd(), signal: controller.signal, onApproval: fn => { state.answer = fn; } })) {
      events.push(event);
      if (event.type === 'approval') {
        controller.abort();
        expect(must(state.answer, 'approval responder')(event.id, true)).toBe(false);
      }
    }
    const last = events.at(-1);
    expect(last?.type === 'done' ? last.status : undefined).toBe('stopped');
  });
}

test('interactive requests stay local to eligible chat turns', () => {
  const base: AgentOptions = { prompt: 'test', cwd: '/proj', permission: 'ask', onApproval() {} };
  expect(canAsk(base)).toBe(true);
  expect(canAsk({ ...base, protectWrites: true })).toBe(true);
  const disallowed: Array<Partial<AgentOptions>> = [
    { minimal: true }, { sideChat: true },
    { onApproval: undefined }, { permission: 'read-only' }, { permission: 'edit' },
  ];
  for (const flags of disallowed) expect(canAsk({ ...base, ...flags })).toBeFalsy();
});

test('interactiveProtocol enforces worktree write boundaries when protectWrites is enabled', () => {
  const runCodex = (cwd: string, artifactOutput: string) => {
    const sent: CliRecord[] = [];
    const events: AgentEvent[] = [];
    const client = interactiveProtocol(
      { agent: 'codex', cwd, artifactOutput, protectWrites: true, prompt: 'test' },
      data => sent.push(data),
      e => events.push(e),
      e => { if (e) events.push(e); },
    );
    client.start();
    client.receive({ id: 'init', result: {} });
    client.receive({ id: 'settings', result: { config: {} } });
    client.receive({ id: 'open', result: { thread: { id: 's' } } });
    client.receive({ id: 'run', result: { turn: { id: 't' } } });
    return { client, sent, events };
  };

  // Codex: allow changes inside cwd and artifactOutput; deny outside & relative ../ escape.
  const cx = runCodex('/wt', '/out');
  cx.client.receive({
    method: 'item/started',
    params: { threadId: 's', turnId: 't', item: { id: 'f1', type: 'fileChange', changes: [{ path: '/wt/src/a.js' }] } },
  });
  cx.client.receive({ id: 1, method: 'item/fileChange/requestApproval', params: { threadId: 's', turnId: 't', itemId: 'f1' } });
  expect(cx.events.filter(e => e.type === 'approval')).toHaveLength(1);
  cx.client.receive({
    method: 'item/started',
    params: { threadId: 's', turnId: 't', item: { id: 'f2', type: 'fileChange', changes: [{ path: '/out/plan.md' }] } },
  });
  cx.client.receive({ id: 2, method: 'item/fileChange/requestApproval', params: { threadId: 's', turnId: 't', itemId: 'f2' } });
  expect(cx.events.filter(e => e.type === 'approval')).toHaveLength(2);
  cx.client.receive({
    method: 'item/started',
    params: { threadId: 's', turnId: 't', item: { id: 'f3', type: 'fileChange', changes: [{ path: '../repo/a.js' }] } },
  });
  cx.client.receive({ id: 3, method: 'item/fileChange/requestApproval', params: { threadId: 's', turnId: 't', itemId: 'f3' } });
  expect(cx.sent.at(-1)).toEqual({ id: 3, result: { decision: 'decline' } });
  expect(cx.events.at(-1)).toMatchObject({ type: 'denied', write: true, path: '../repo/a.js' });
  cx.client.receive({
    id: 4, method: 'item/fileChange/requestApproval',
    params: { threadId: 's', turnId: 't', grantRoot: '/repo', changes: [{ path: '/wt/a.js' }] },
  });
  expect(cx.sent.at(-1)).toEqual({ id: 4, result: { decision: 'decline' } });
  expect(cx.events.at(-1)).toMatchObject({ type: 'denied', write: true, path: '/repo' });
  cx.client.receive({
    id: 5, method: 'item/commandExecution/requestApproval',
    params: { threadId: 's', turnId: 't', command: 'rm -rf x', cwd: '/repo' },
  });
  expect(cx.sent.at(-1)).toEqual({ id: 5, result: { decision: 'decline' } });
  expect(cx.events.at(-1)).toMatchObject({ type: 'denied', write: false, path: '/repo' });
  expect(cx.events.filter(e => e.type === 'approval')).toHaveLength(2);

  // Antigravity ACP: allow inside cwd (formatting CommandLine/Path); deny write or cwd outside.
  const sent: CliRecord[] = [];
  const events: AgentEvent[] = [];
  const agyClient = interactiveProtocol(
    { agent: 'agy', cwd: '/wt', artifactOutput: '/out', protectWrites: true, prompt: 'test' },
    data => sent.push(data),
    e => events.push(e),
    e => { if (e) events.push(e); },
  );
  agyClient.start();
  agyClient.receive({ id: 'init', result: {} });
  agyClient.receive({ id: 'open', result: { sessionId: 's' } });
  const options = [{ kind: 'allow_once', optionId: 'yes' }, { kind: 'reject_once', optionId: 'no' }];
  agyClient.receive({
    id: 10, method: 'session/request_permission',
    params: { sessionId: 's', options, toolCall: { title: 'Edit file', kind: 'edit', rawInput: { Path: '/wt/a.js', CommandLine: 'sed -i' } } },
  });
  expect(events.at(-1)).toMatchObject({ type: 'approval', tool: 'Edit file', write: true, detail: 'sed -i\n/wt/a.js' });
  agyClient.receive({
    id: 11, method: 'session/request_permission',
    params: { sessionId: 's', options, toolCall: { title: 'Edit outside', kind: 'edit', rawInput: { TargetFile: '/repo/secret.js' } } },
  });
  expect(sent.at(-1)).toEqual({ id: 11, result: { outcome: { outcome: 'selected', optionId: 'no' } } });
  expect(events.at(-1)).toMatchObject({ type: 'denied', tool: 'Edit outside', path: '/repo/secret.js', write: true });
  agyClient.receive({
    id: 12, method: 'session/request_permission',
    params: { sessionId: 's', options, toolCall: { title: 'Run outside', kind: 'execute', rawInput: { CommandLine: 'ls', Cwd: '/repo' } } },
  });
  expect(sent.at(-1)).toEqual({ id: 12, result: { outcome: { outcome: 'selected', optionId: 'no' } } });
  expect(events.at(-1)).toMatchObject({ type: 'denied', tool: 'Run outside', path: '/repo', write: false });
  expect(events.filter(e => e.type === 'approval')).toHaveLength(1);
});

test('ACP never selects a persistent grant and rejects an unsupported HTTP transport', () => {
  const sent: CliRecord[] = [];
  const events: AgentEvent[] = [];
  const client = interactiveProtocol({ agent:'agy', cwd:'/tmp', prompt:'test' }, data => sent.push(data), e => events.push(e), e => { if (e) events.push(e); });
  client.start();
  client.receive({ id:'init', result:{} });
  client.receive({ id:'open', result:{sessionId:'s'} });
  client.receive({ method:'session/request_permission', id:3, params:{ sessionId:'s', toolCall:{title:'write'},
    options:[{kind:'allow_always', optionId:'always'}] } });
  expect((sent.at(-1) as { result?: { outcome?: { outcome?: string } } })?.result?.outcome?.outcome).toBe('cancelled');
  const http = interactiveProtocol({ agent: 'agy', cwd: '/tmp', prompt: 'test', servers: [{ name: 'ext', type: 'http' }] }, () => {}, () => {}, e => { if (e) events.push(e); });
  http.receive({id:'init',result:{}});
  const last = events.at(-1);
  expect(last?.type === 'done' ? last.status : undefined).toBe('error');
});

test('bridge replays a pending card once, never the resolved card or a new prompt', async () => {
  const transport = memoryTransport();
  const sockets: Array<{ close: () => void }> = [];
  class Socket extends transport.WebSocket {
    constructor(url: string | URL) { super(url); sockets.push(this); }
  }
  const { url, server, sessions } = await startBridge({ serve: options => transport.serve(options) });
  const connect = () => createBridgePlatform({ url, WebSocket: Socket as unknown as typeof WebSocket });
  try {
    const first = connect();
    const running = first.sessions.start('rpc', process.execPath, ['-e', fixture], { cwd: process.cwd(),
      interactive: { agent:'codex', cwd:process.cwd(), prompt:'test' } });
    const ready = Promise.withResolvers<void>();
    running.onOutput('stdout', chunk => { if (chunk.includes('"approval"')) ready.resolve(); });
    await ready.promise;
    sockets[0]?.close();
    const platform = connect();
    async function replay() {
      const events: AgentEvent[] = [];
      const state: { answer: ((id: string, allow: boolean, message?: string) => boolean) | null } = { answer: null };
      for await (const event of codex.attach(platform, { cwd: process.cwd(), prompt: '', sessionKey:'rpc', permission:'ask', onApproval: fn => { state.answer = fn; } })) {
        events.push(event);
        if (event.type === 'approval') must(state.answer, 'approval responder')(event.id, true);
      }
      return events;
    }
    const pending = await replay();
    expect(pending.filter(e => e.type === 'approval')).toHaveLength(1);
    const pendingLast = pending.at(-1);
    expect(pendingLast?.type === 'done' ? pendingLast.status : undefined).toBe('success');
    const completed = await replay();
    expect(completed.some(e => e.type === 'approval')).toBe(false);
    expect(completed.flatMap(e => (e.type === 'text' && e.delta ? [e.delta] : []))).toEqual(['accept']);
    expect(sessions.list()).toHaveLength(1);
  } finally {
    sessions.dispose();
    await server.stop(true);
  }
});

test('Codex Tanya matches cumulative reasoning counts to the resumed turn and its latest request', async () => {
  const sessionId = '01a28842-8e8c-7ed1-be79-a29f85bde52e';
  const events: AgentEvent[] = [];
  const client = interactiveProtocol({ agent: 'codex', cwd: '/proj', prompt: 'test' }, () => {}, event => events.push(event), () => {});
  client.start();
  client.receive({ id: 'init', result: {} });
  client.receive({ id: 'settings', result: { config: {} } });
  client.receive({ id: 'open', result: { thread: { id: sessionId } } });
  client.receive({ method: 'thread/tokenUsage/updated', params: { threadId: sessionId, tokenUsage: {
    total: { inputTokens: 125000, outputTokens: 5300, cachedInputTokens: 90000, reasoningOutputTokens: 400 },
    last: { inputTokens: 31000 }, modelContextWindow: 475000,
  } } });
  expect(events.at(-1)).toMatchObject({ type: 'usage', inputTokens: 125000, contextTokens: 31000, contextWindow: 475000 });
  const records = [];
  for (const [input_tokens, output_tokens, cached_input_tokens, reasoning_output_tokens] of [
    [80000, 5000, 60000, 350], [125000, 5300, 90000, 400],
  ]) {
    const total_token_usage = { input_tokens, output_tokens, cached_input_tokens, reasoning_output_tokens };
    records.push({ type: 'task_started' }, { type: 'token_count', info: { total_token_usage } }, { type: 'task_complete' });
  }
  const stdout = records.map(payload => JSON.stringify({ type: 'event_msg', payload })).join('\n');
  const platform = mockPlatform({
    fs: { home: async () => '/fixture' },
    proc: { run: async cmd => mockExecResult({ code: 0, stdout: cmd.endsWith('/find') ? '/fixture/log' : stdout }) },
  });
  events.push({ type: 'done', status: 'success' });
  async function* eventStream(items: AgentEvent[]) { yield* items; }
  const normalized = await Array.fromAsync(withCodexContext(platform, { cwd: '/proj', prompt: '', sessionId }, eventStream(events)));
  expect(normalized.at(-2)).toMatchObject({
    usageScope: 'turn', inputTokens: 45000, outputTokens: 300, cacheReadTokens: 30000, thinkingTokens: 50,
    contextTokens: 31000, contextWindow: 475000,
  });
});

for (const keepAlive of [false, true]) {
  test(`Claude withdraws cancelled requests and accepts a single response (warm: ${keepAlive})`, async () => {
    const platform = createNodePlatform();
    const spawn = platform.proc.spawn;
    // The spawned process is a fixture, so the test must not depend on an installed CLI.
    platform.fs.exists = async () => true;
    platform.proc.spawn = (_cmd, _args, opts) => spawn(process.execPath, ['-e', `
      const emit = value => console.log(JSON.stringify(value));
      for await (const line of console) {
        if (!line.trim()) continue;
        const record = JSON.parse(line);
        if (record.type === 'user') {
          emit({type:'system',subtype:'init',session_id:'warm-ask'});
          const request = {subtype:'can_use_tool',tool_name:'Bash',input:{command:'pwd'}};
          emit({type:'control_request',request_id:'a',request});
          emit({type:'control_cancel_request',request_id:'a'});
          emit({type:'control_request',request_id:'b',request});
        } else {
          const {response} = record;
          if (response.request_id !== 'b' || response.subtype !== 'success'
            || response.response.behavior !== 'deny') process.exit(2);
          emit({type:'result',subtype:'success',result:'ok'});
        }
      }
    `], opts);
    const state: { answer: ((id: string, allow: boolean, message?: string) => boolean) | null } = { answer: null };
    const events: AgentEvent[] = [];
    for await (const event of claude.run(platform, {
      prompt: 'test', cwd: process.cwd(), permission: 'ask', keepAlive, warmIdleMs: 10,
      onApproval: fn => { state.answer = fn; },
    })) {
      events.push(event);
      if (event.type === 'approval' && event.id === 'b') {
        const answer = must(state.answer, 'approval responder');
        expect(answer('a', true)).toBe(false);
        expect(answer('b', false)).toBe(true);
        expect(answer('b', true)).toBe(false);
      }
    }
    expect(events).toContainEqual({ type: 'approval-resolved', id: 'a' });
    expect(events.at(-1)).toEqual({ type: 'done', status: 'success' });
  });
}

test('agy uses ACP with --include-default-customizations=false for local Plan and Auto turns', async () => {
  expect(agy.buildAcpArgs({ cwd: '/proj', prompt: '', permission: 'read-only', artifactOutput: '/out' }))
    .toEqual(['acp', '--include-default-customizations=false', '--sandbox', '--add-dir=/proj']);
  expect(agy.buildAcpArgs({ cwd: '/proj', prompt: '', permission: 'edit', artifactOutput: '/out' }))
    .toEqual(['acp', '--include-default-customizations=false', '--dangerously-skip-permissions', '--add-dir=/proj', '--add-dir=/out']);
  expect(agy.buildAcpArgs({ cwd: '/wt', prompt: '', permission: 'edit', protectWrites: true, artifactOutput: '/out' }))
    .toEqual(['acp', '--include-default-customizations=false', '--sandbox', '--add-dir=/wt', '--add-dir=/out']);
  expect(agy.useAcp({ cwd: '/proj', prompt: '', permission: 'read-only' }, mockPlatform({ kind: 'desktop' }))).toBe(true);
  expect(agy.useAcp({ cwd: '/proj', prompt: '', permission: 'edit' }, mockPlatform({ kind: 'bridge' }))).toBe(true);
  expect(agy.useAcp({ cwd: '/proj', prompt: '', permission: 'edit', minimal: true }, mockPlatform({ kind: 'desktop' }))).toBe(true);
  expect(agy.buildAcpArgs({ cwd: '/proj', prompt: '', permission: 'edit', artifactOutput: '/out', minimal: true }))
    .toEqual(['acp', '--include-default-customizations=false', '--sandbox', '--add-dir=/proj']);

  // Plan auto-denies permission requests; Auto auto-approves them; both configure base model, thought_level, and mode.
  for (const [permission, expectedMode, expectedOption, expectDenied] of [
    ['read-only', 'plan', 'no', true],
    ['edit', 'auto', 'yes', false],
  ] as const) {
    const sent: CliRecord[] = [];
    const events: AgentEvent[] = [];
    const client = interactiveProtocol(
      { agent: 'agy', cwd: '/proj', prompt: 'halo', model: 'gemini-4-neon-medium', effort: 'medium', permission },
      data => sent.push(data),
      e => events.push(e),
      e => { if (e) events.push(e); },
    );
    client.start();
    client.receive({ id: 'init', result: { protocolVersion: 1 } });
    client.receive({
      id: 'open',
      result: {
        sessionId: 'acp-1',
        configOptions: [
          { id: 'model', category: 'model', currentValue: 'gemini-4-carbon', options: [{ value: 'gemini-4-neon' }, { value: 'gemini-4-carbon' }] },
          { id: 'thought_level', category: 'thought_level', currentValue: 'high', options: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }] },
          { id: 'mode', category: 'mode', currentValue: 'default', options: [{ value: 'default' }, { value: 'auto' }, { value: 'plan' }] },
        ],
      },
    });
    expect(sent.at(-1)).toEqual({ id: 'config', method: 'session/set_config_option', params: { sessionId: 'acp-1', configId: 'model', value: 'gemini-4-neon' } });
    client.receive({ id: 'config', result: {} });
    expect(sent.at(-1)).toEqual({ id: 'config', method: 'session/set_config_option', params: { sessionId: 'acp-1', configId: 'thought_level', value: 'medium' } });
    client.receive({ id: 'config', result: {} });
    expect(sent.at(-1)).toEqual({ id: 'config', method: 'session/set_config_option', params: { sessionId: 'acp-1', configId: 'mode', value: expectedMode } });
    client.receive({ id: 'config', result: {} });
    expect(sent.at(-1)).toEqual({ id: 'run', method: 'session/prompt', params: { sessionId: 'acp-1', prompt: [{ type: 'text', text: 'halo' }] } });

    client.receive({
      id: 9, method: 'session/request_permission',
      params: {
        sessionId: 'acp-1',
        toolCall: { title: 'Edit file', kind: 'edit', rawInput: { Path: '/proj/a.js' } },
        options: [{ kind: 'reject_once', optionId: 'no' }, { kind: 'allow_once', optionId: 'yes' }],
      },
    });
    expect(events.filter(e => e.type === 'approval')).toHaveLength(0);
    expect(sent.at(-1)).toEqual({ id: 9, result: { outcome: { outcome: 'selected', optionId: expectedOption } } });
    expect(events.some(e => e.type === 'denied')).toBe(expectDenied);

    client.receive({
      method: 'session/update',
      params: {
        sessionId: 'acp-1',
        update: {
          sessionUpdate: 'usage_update',
          used: 17005,
          size: 1048576,
          _meta: { antigravity: { turnUsage: { inputTokens: 16969, outputTokens: 36, cachedReadTokens: 1200, cachedWriteTokens: 0, thoughtTokens: 34 } } },
        },
      },
    });
    client.receive({
      id: 'run',
      result: { stopReason: 'end_turn', usage: { inputTokens: 16969, outputTokens: 36, cachedReadTokens: 1200, cachedWriteTokens: 0, thoughtTokens: 34 } },
    });
    const usages = events.filter(e => e.type === 'usage');
    expect(usages.at(-1)).toEqual({
      type: 'usage', usageScope: 'turn', inputTokens: 18169, outputTokens: 36, cacheReadTokens: 1200, cacheWriteTokens: 0,
      thinkingTokens: 34, contextTokens: 17005, contextWindow: 1048576,
    });
  }
});

test('agy ACP sideChat forks the parent session and guards against missing fork support or unchanged session ID', () => {
  expect(agy.useAcp({ cwd: '/proj', prompt: '', permission: 'read-only', sideChat: true }, mockPlatform({ kind: 'desktop' }))).toBe(true);

  const missingEvents: AgentEvent[] = [];
  const missingClient = interactiveProtocol(
    { agent: 'agy', cwd: '/proj', prompt: 'tanya', sessionId: 'parent-1', permission: 'read-only', sideChat: true },
    () => {},
    e => missingEvents.push(e),
    e => { if (e) missingEvents.push(e); },
  );
  missingClient.start();
  missingClient.receive({ id: 'init', result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: {} } } });
  expect(missingEvents.some(e => e.type === 'error' && /fork/i.test(e.message))).toBe(true);
  expect(missingEvents.at(-1)).toEqual({ type: 'done', status: 'error' });

  const sameIdEvents: AgentEvent[] = [];
  const sameIdClient = interactiveProtocol(
    { agent: 'agy', cwd: '/proj', prompt: 'tanya', sessionId: 'parent-1', permission: 'read-only', sideChat: true },
    () => {},
    e => sameIdEvents.push(e),
    e => { if (e) sameIdEvents.push(e); },
  );
  sameIdClient.start();
  sameIdClient.receive({ id: 'init', result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { fork: {} } } } });
  sameIdClient.receive({ id: 'open', result: { sessionId: 'parent-1' } });
  expect(sameIdEvents.some(e => e.type === 'error' && /fork sesi terpisah/i.test(e.message))).toBe(true);
  expect(sameIdEvents.at(-1)).toEqual({ type: 'done', status: 'error' });
});

test('agy ACP emits thinking steps, file/command step info, and ESESSIONMISSING on missing sessions', () => {
  const events: AgentEvent[] = [];
  const client = interactiveProtocol(
    { agent: 'agy', cwd: '/proj', prompt: 'cek', permission: 'edit' },
    () => {},
    e => events.push(e),
    e => { if (e) events.push(e); },
  );
  client.start();
  client.receive({ id: 'init', result: { protocolVersion: 1 } });
  client.receive({ id: 'open', result: { sessionId: 'acp-work' } });
  client.receive({ method: 'session/update', params: { sessionId: 'acp-work', update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Langkah 1. ' } } } });
  client.receive({ method: 'session/update', params: { sessionId: 'acp-work', update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Baca file.' } } } });
  expect(events.at(-1)).toEqual({ type: 'step', key: 'thought-0', kind: 'thinking', state: 'running', title: 'Penalaran', detail: 'Langkah 1. Baca file.' });

  client.receive({
    method: 'session/update',
    params: {
      sessionId: 'acp-work',
      update: { sessionUpdate: 'tool_call', toolCallId: 't1', kind: 'read', status: 'completed', title: 'read_file', locations: [{ path: '/proj/a.js' }] },
    },
  });
  expect(events).toContainEqual({ type: 'step', key: 'thought-0', kind: 'thinking', state: 'done', title: 'Penalaran', detail: 'Langkah 1. Baca file.' });
  expect(events.at(-1)).toMatchObject({ type: 'step', key: 't1', kind: 'file', state: 'done', info: { op: 'read', path: '/proj/a.js' } });

  // Filenames containing "edit" (e.g. editor-*.js) or "create" in ACP titles must never turn reads/searches into edits.
  client.receive({
    method: 'session/update',
    params: {
      sessionId: 'acp-work',
      update: {
        sessionUpdate: 'tool_call', toolCallId: 't-read-editor', kind: 'read', status: 'completed',
        title: 'Read src/ui/editor-surface.js',
        rawInput: { Path: '/proj/src/ui/editor-surface.js' },
      },
    },
  });
  expect(events.at(-1)).toMatchObject({ type: 'step', key: 't-read-editor', kind: 'file', state: 'done', info: { op: 'read', path: '/proj/src/ui/editor-surface.js' } });

  client.receive({
    method: 'session/update',
    params: {
      sessionId: 'acp-work',
      update: {
        sessionUpdate: 'tool_call', toolCallId: 't-read-create', kind: 'read', status: 'completed',
        title: 'Read src/ui/create-user.js',
        rawInput: { Path: '/proj/src/ui/create-user.js' },
      },
    },
  });
  expect(events.at(-1)).toMatchObject({ type: 'step', key: 't-read-create', kind: 'file', state: 'done', info: { op: 'read', path: '/proj/src/ui/create-user.js' } });

  client.receive({
    method: 'session/update',
    params: {
      sessionId: 'acp-work',
      update: {
        sessionUpdate: 'tool_call', toolCallId: 't-edit-diff', kind: 'edit', status: 'completed',
        title: 'Edit src/ui/create-user.js',
        rawInput: { Path: '/proj/src/ui/create-user.js', Target: 'old', Replacement: 'new' },
      },
    },
  });
  expect(events.at(-1)).toMatchObject({ type: 'step', key: 't-edit-diff', kind: 'file', state: 'done', info: { op: 'edit', path: '/proj/src/ui/create-user.js', added: 1, removed: 1 } });

  client.receive({
    method: 'session/update',
    params: {
      sessionId: 'acp-work',
      update: {
        sessionUpdate: 'tool_call', toolCallId: 't-create-diff', kind: 'edit', status: 'completed',
        title: 'Write src/ui/editor-new.js',
        rawInput: { Path: '/proj/src/ui/editor-new.js', Content: 'export {};\n' },
      },
    },
  });
  expect(events.at(-1)).toMatchObject({ type: 'step', key: 't-create-diff', kind: 'file', state: 'done', info: { op: 'create', path: '/proj/src/ui/editor-new.js', added: 1, removed: 0 } });

  client.receive({
    method: 'session/update',
    params: {
      sessionId: 'acp-work',
      update: {
        sessionUpdate: 'tool_call', toolCallId: 't-search-editor', kind: 'search', status: 'completed',
        title: 'Search code-editor.css',
        rawInput: { Path: '/proj/styles/code-editor.css' },
      },
    },
  });
  expect(events.at(-1)).toMatchObject({ type: 'step', key: 't-search-editor', kind: 'file', state: 'done', info: { op: 'search', path: '/proj/styles/code-editor.css' } });

  client.receive({
    method: 'session/update',
    params: {
      sessionId: 'acp-work',
      update: {
        sessionUpdate: 'tool_call', toolCallId: 't-untyped-read', status: 'completed',
        title: 'Read src/ui/editor-assets.js',
        rawInput: { Path: '/proj/src/ui/editor-assets.js' },
      },
    },
  });
  expect(events.at(-1)).toMatchObject({ type: 'step', key: 't-untyped-read', kind: 'tool', state: 'done', info: { op: 'read', path: '/proj/src/ui/editor-assets.js' } });

  client.receive({
    method: 'session/update',
    params: {
      sessionId: 'acp-work',
      update: {
        sessionUpdate: 'tool_call', toolCallId: 't-edit-pathonly', kind: 'edit', status: 'completed',
        title: 'Edit src/ui/editor-diff.js',
        rawInput: { Path: '/proj/src/ui/editor-diff.js' },
      },
    },
  });
  expect(events.at(-1)).toMatchObject({ type: 'step', key: 't-edit-pathonly', kind: 'file', state: 'done', info: { op: 'edit', path: '/proj/src/ui/editor-diff.js' } });

  client.receive({
    method: 'session/update',
    params: {
      sessionId: 'acp-work',
      update: { sessionUpdate: 'tool_call', toolCallId: 't2', kind: 'execute', status: 'in_progress', title: 'run_command', rawInput: { CommandLine: 'git status' } },
    },
  });
  expect(events.at(-1)).toMatchObject({ type: 'step', key: 't2', kind: 'command', state: 'running', detail: 'git status', info: { op: 'command', command: 'git status' } });

  client.receive({ method: 'session/update', params: { sessionId: 'acp-work', update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Siap jawab.' } } } });
  client.receive({ method: 'session/update', params: { sessionId: 'acp-work', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Selesai.' } } } });
  expect(events).toContainEqual({ type: 'step', key: 'thought-1', kind: 'thinking', state: 'done', title: 'Penalaran', detail: 'Siap jawab.' });

  const missingEvents: AgentEvent[] = [];
  const missingClient = interactiveProtocol(
    { agent: 'agy', cwd: '/proj', prompt: 'lanjut', sessionId: 'gone-1', permission: 'edit' },
    () => {},
    e => missingEvents.push(e),
    e => { if (e) missingEvents.push(e); },
  );
  missingClient.start();
  missingClient.receive({ id: 'init', result: { protocolVersion: 1 } });
  missingClient.receive({ id: 'open', error: { code: -32002, message: 'Session not found: gone-1' } });
  expect(missingEvents).toContainEqual({ type: 'error', code: 'ESESSIONMISSING', message: 'Session not found: gone-1' });
  expect(missingEvents.at(-1)).toEqual({ type: 'done', status: 'error' });
});

test('interactiveProcess masks teardown SIGTERM/SIGKILL after a completed turn so ECLI is never emitted', async () => {
  const platform = mockPlatform({
    kind: 'desktop',
    fs: { home: async () => '/home/test', exists: async () => true },
    proc: {
      spawn() {
        const listeners: Array<(chunk: string) => void> = [];
        const exitBox: { fn: ((code: number | null, signal: string | null) => void) | null } = { fn: null };
        const emit = (record: Record<string, unknown>) => listeners.forEach(cb => cb(`${JSON.stringify(record)}\n`));
        return mockProcessHandle({
          pid: Promise.resolve(4242),
          onOutput(type, fn) { if (type === 'stdout') listeners.push(fn); },
          onExit(fn) { exitBox.fn = fn; },
          async write(chunk) {
            for (const line of chunk.split('\n').filter(Boolean)) {
              const msg = JSON.parse(line) as { id?: string | number; method?: string };
              if (msg.method === 'initialize') emit({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } });
              else if (msg.method === 'session/new') emit({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'acp-teardown' } });
              else if (msg.method === 'session/prompt') {
                emit({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp-teardown', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Halo' } } } });
                emit({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn', usage: { inputTokens: 100, outputTokens: 5 } } });
              }
            }
          },
          // Simulate agy acp ignoring stdin EOF until killed by teardown timer.
          async end() {},
          async kill(sig) { queueMicrotask(() => exitBox.fn?.(null, sig ?? null)); },
        });
      },
    },
  });
  const events: AgentEvent[] = [];
  for await (const event of agy.run(platform, { cwd: '/proj', prompt: 'hi', permission: 'edit' })) events.push(event);
  expect(events.some(e => e.type === 'error')).toBe(false);
  expect(events).toContainEqual({ type: 'text', delta: 'Halo' });
  expect(events.at(-1)).toEqual({ type: 'done', status: 'success' });
});

test('agy ACP Plan mode enforces web and MCP grants while keeping edits and commands denied', () => {
  const options = [{ kind: 'reject_once', optionId: 'no' }, { kind: 'allow_once', optionId: 'yes' }];
  const startPlan = (extra: Partial<InteractiveOptions>) => {
    const sent: CliRecord[] = [];
    const events: AgentEvent[] = [];
    const client = interactiveProtocol(
      { agent: 'agy', cwd: '/proj', prompt: 'cek', permission: 'read-only', ...extra },
      data => sent.push(data),
      e => events.push(e),
      e => { if (e) events.push(e); },
    );
    client.start();
    client.receive({ id: 'init', result: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } } });
    client.receive({ id: 'open', result: { sessionId: 'acp-plan' } });
    const ask = (id: number, toolCall: Record<string, unknown>) => {
      client.receive({ id, method: 'session/request_permission', params: { sessionId: 'acp-plan', toolCall, options } });
      return (sent.at(-1) as { result?: { outcome?: { optionId?: string } } })?.result?.outcome?.optionId;
    };
    return { ask, events };
  };

  // Ungranted Plan denies web tools with web: true so UI offers network grant instead of Auto.
  const plain = startPlan({});
  expect(plain.ask(1, { title: 'search_web', kind: 'search' })).toBe('no');
  expect(plain.events.at(-1)).toMatchObject({ type: 'denied', tool: 'search_web', write: false, web: true });
  expect(plain.ask(2, { title: 'Fetch URL', kind: 'fetch' })).toBe('no');
  expect(plain.events.at(-1)).toMatchObject({ type: 'denied', tool: 'Fetch URL', write: false, web: true });
  expect(plain.ask(3, { title: 'mcp__crm__list', kind: 'other' })).toBe('no');
  expect(plain.events.at(-1)).toMatchObject({ type: 'denied', tool: 'mcp__crm__list' });
  const deniedMcp = plain.events.at(-1);
  // AgentEvent omits `web?` even though interactive-protocols.ts emits it at runtime.
  expect(deniedMcp?.type === 'denied' ? (deniedMcp as { web?: boolean }).web : undefined).toBeUndefined();

  // networkAccess approves web tools only; writes and commands stay denied.
  const net = startPlan({ networkAccess: true });
  expect(net.ask(1, { title: 'search_web', kind: 'search' })).toBe('yes');
  expect(net.ask(2, { title: 'Fetch URL', kind: 'fetch' })).toBe('yes');
  expect(net.ask(3, { title: 'Edit file', kind: 'edit', rawInput: { Path: '/proj/a.js' } })).toBe('no');
  expect(net.ask(4, { title: 'run_command', kind: 'execute', rawInput: { CommandLine: 'ls' } })).toBe('no');

  // mcpAccess approves MCP tools for configured servers; edits, commands, file reads, and ungranted web stay denied.
  const mcp = startPlan({ mcpAccess: true, servers: [{ name: 'crm', type: 'http', url: 'https://example.org/mcp', headers: [] }] });
  expect(mcp.ask(1, { title: 'mcp__crm__list', kind: 'other' })).toBe('yes');
  expect(mcp.ask(2, { title: 'crm_get_deal', kind: 'other' })).toBe('yes');
  expect(mcp.ask(3, { title: 'Edit file', kind: 'edit', rawInput: { Path: '/proj/a.js' } })).toBe('no');
  expect(mcp.ask(4, { title: 'run_command', kind: 'execute', rawInput: { CommandLine: 'ls' } })).toBe('no');
  expect(mcp.ask(5, { title: 'read_file', kind: 'read', rawInput: { Path: '/other/secret.txt' } })).toBe('no');
  expect(mcp.ask(6, { title: 'search_web', kind: 'search' })).toBe('no');
});

test('Codex app-server compaction updates one readable step', () => {
  const events: AgentEvent[] = [];
  const client = interactiveProtocol({ agent: 'codex', permission: 'ask', prompt: 'x', cwd: '/proj', sessionId: 's' },
    () => {}, event => events.push(event), () => {});
  client.start();
  client.receive({ id: 'init', result: {} });
  client.receive({ id: 'settings', result: { config: {} } });
  client.receive({ id: 'open', result: { thread: { id: 's' } } });
  client.receive({ id: 'run', result: { turn: { id: 't' } } });
  for (const method of ['item/started', 'item/completed']) {
    client.receive({ method, params: { threadId: 's', turnId: 't', item: { type: 'contextCompaction', id: 'k' } } });
  }
  expect(events.filter((event): event is StepEvent => event.type === 'step' && event.key === 'k').map(({ title, state }) => [title, state]))
    .toEqual([['Konteks dipadatkan', 'running'], ['Konteks dipadatkan', 'done']]);
});

test('unexpected RPC fields leave the active turn and its step identity intact', () => {
  for (const agent of ['codex', 'agy'] as const) {
    const events: AgentEvent[] = [];
    const client = interactiveProtocol({ agent, cwd: '/wt', prompt: 'Periksa' }, () => {},
      event => events.push(event), event => { if (event) events.push(event); });
    client.start();
    client.receive({ id: 'init', result: {} });
    if (agent === 'codex') client.receive({ id: 'settings', result: {} });
    client.receive({ id: 'open', result: agent === 'codex' ? { thread: { id: 's' } } : { sessionId: 's' } });
    client.receive(null);
    client.receive({ method: 42, params: {} });
    if (agent === 'codex') {
      client.receive({ id: 'run', result: { turn: { id: 't' } } });
      const notify = (method: string, params: Record<string, unknown>) => client.receive({ method, params: { threadId: 's', turnId: 't', ...params } });
      notify('item/started', { item: { id: 'file', type: 'fileChange', changes: 'unexpected' } });
      notify('item/completed', { item: { id: 'unknown', type: 'constructor' } });
      notify('thread/tokenUsage/updated', { tokenUsage: { total: true } });
      notify('item/completed', { item: { id: 'file', type: 'fileChange', changes: [null, { path: '/wt/a.js' }] } });
      notify('turn/completed', { turn: { id: 't', status: 'completed' } });
    } else {
      const update = (data: Record<string, unknown>) => client.receive({ method: 'session/update', params: { sessionId: 's', update: data } });
      update({ sessionUpdate: 'tool_call', toolCallId: 'file', kind: 'edit', locations: { path: '/wt/a.js' } });
      update({ sessionUpdate: 'usage_update', _meta: { antigravity: { turnUsage: { inputTokens: { toString: null } } } } });
      update({ sessionUpdate: 'tool_call_update', toolCallId: 'file', status: 'completed', content: { text: 'unexpected' } });
      client.receive({ id: 'run', result: { stopReason: 'end_turn' } });
    }
    expect(events.filter(event => event?.type === 'step')).toMatchObject([
      { key: 'file', state: 'running' }, { key: 'file', state: 'done' },
    ]);
    expect(events.filter(event => event?.type === 'done' || event?.type === 'error')).toEqual([{ type: 'done', status: 'success' }]);
  }
});

test('write-limited Antigravity Auto approves in-scope commands and asks only when targeting outside folders', () => {
  const sent: CliRecord[] = [];
  const events: AgentEvent[] = [];
  const client = interactiveProtocol({ agent: 'agy', cwd: '/proj', prompt: 'halo', permission: 'edit', protectWrites: true },
    data => sent.push(data), event => events.push(event), () => {});
  client.start();
  client.receive({ id: 'init', result: { protocolVersion: 1 } });
  client.receive({ id: 'open', result: { sessionId: 's', configOptions: [
    { id: 'mode', category: 'mode', currentValue: 'auto', options: [{ value: 'default' }, { value: 'auto' }, { value: 'plan' }] },
  ] } });
  expect(sent.at(-1)).toMatchObject({ method: 'session/set_config_option', params: { configId: 'mode', value: 'default' } });
  client.receive({ id: 'config', result: {} });
  const ask = (id: number, rawInput: object) => client.receive({ id, method: 'session/request_permission', params: {
    sessionId: 's', toolCall: { title: 'Jalankan', kind: 'execute', rawInput },
    options: [{ kind: 'reject_once', optionId: 'no' }, { kind: 'allow_once', optionId: 'yes' }],
  } });
  ask(1, { CommandLine: 'ls', Cwd: '/proj', BypassSandbox: false });
  expect(sent.at(-1)).toMatchObject({ id: 1, result: { outcome: { optionId: 'yes' } } });
  ask(2, { CommandLine: 'git push', Cwd: '/proj', BypassSandbox: true });
  expect(sent.at(-1)).toMatchObject({ id: 2, result: { outcome: { optionId: 'yes' } } });
  expect(events.filter(event => event.type === 'approval')).toHaveLength(0);
  ask(3, { CommandLine: 'cd /lain && git push', Cwd: '/proj', BypassSandbox: true });
  expect(events.filter(event => event.type === 'approval')).toMatchObject([{ sandboxExit: { command: 'cd /lain && git push', cwd: '/proj' } }]);
  expect(sent.at(-1)).toMatchObject({ id: 2 });
});
