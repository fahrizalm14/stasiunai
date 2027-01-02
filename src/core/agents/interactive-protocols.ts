import { prCreationInfo } from './pr-output.js';
// Single-turn RPC clients. The process owner runs the handshake exactly once, including across UI reloads.
import { normalizeTodos, planStep } from './plan-step.js';
import { commandTargetsOutside } from '../command-grant.js';
import { isInsidePath, normalizeAbsolutePath } from '../scoped-files.js';
import { isMissingSessionError, MISSING_SESSION_CODE } from './missing-session.js';
import { CLI_AUTH_CODE, isCliAuthError, sanitizeErrorMessage } from './turn-errors.js';
import { inclusiveInput } from './agy-usage.js';
import { failureEvents, step, toolLabel } from './common.js';
import { acpMcpCall, acpStepInfo, acpToolKind, createAcpBackground, isAcpMcpTool, isAcpWebTool } from './acp-tools.js';
import { codexAppEvents } from './codex-app-events.js';

import { array, finite, isRecord, numeric, record, records, text, type CliRecord } from './cli-data.js';
import type { AgentEvent, AgentOptions } from './common.js';
import type { DoneEvent } from './stream-state.js';
import type { SandboxExit } from '../types.js';

export type RpcId = string | number;
export type RpcFinish = (event: DoneEvent | null, hold?: boolean) => void;
type RpcWrite = (message: CliRecord) => void;
type Emit = (event: AgentEvent) => void;

export interface InteractiveOptions {
  agent: 'codex' | 'agy';
  cwd: string;
  additionalDirs?: string[];
  prompt: string;
  sessionId?: string;
  model?: string;
  effort?: string;
  permission?: AgentOptions['permission'];
  sideChat?: boolean;
  protectWrites?: boolean;
  networkAccess?: boolean;
  mcpAccess?: boolean;
  artifactOutput?: string;
  servers?: (CliRecord & { name: string })[];
  serverNames?: string[];
}
const lines = (...items: unknown[]) => items.map(text).filter(Boolean).join('\n');

const done = (status: DoneEvent['status']): DoneEvent => ({ type: 'done', status });
// Any value other than a plain "no" counts, so an unknown shape is asked about instead of allowed.
const leavesAcpSandbox = (value: unknown) => ![undefined, null, false, '', 'false'].includes(value as null);
const keyOf = (id: RpcId) => typeof id + ':' + id;

export function interactiveProtocol(options: InteractiveOptions, send: RpcWrite, emit: Emit, finish: RpcFinish) {
  const codex = options.agent === 'codex';
  const { sessionId, cwd, prompt, model, effort } = options;
  const fork = !codex && Boolean(options.sideChat && sessionId);
  const preset = options.permission === 'read-only' || options.permission === 'read' ? 'read'
    : options.permission === 'workspace-write' || options.permission === 'edit' || options.permission === 'full' ? 'edit'
      : 'ask';
  const baseRoot = normalizeAbsolutePath(cwd);
  const writableRoots = [...new Set([cwd, ...(options.additionalDirs ?? []), options.artifactOutput].map(normalizeAbsolutePath).filter(Boolean))];
  function outsideWritable(target: unknown) {
    const raw = text(target).trim();
    if (!raw || !writableRoots.length) return false;
    const resolved = normalizeAbsolutePath(raw.startsWith('/') ? raw : baseRoot ? `${baseRoot}/${raw}` : '');
    if (!resolved) return true;
    return !writableRoots.some(root => resolved === root || isInsidePath(root, resolved));
  }
  const pending = new Map<string, (allow: boolean) => void>();
  const tools = new Map<string, CliRecord>();
  let active = false;
  let session = '';
  let stage = 'init';
  const configQueue: { configId: string; value: string }[] = [];
  let lastPlan = '';
  let acpContextTokens = 0;
  let acpContextWindow = 0;
  let thoughtIndex = 0;
  let thoughtActive = false;
  let thoughtText = '';
  const seenRequests = new Set<string>();
  const background = createAcpBackground(emit);
  function finishThought() {
    if (!thoughtActive) return;
    emit({ type: 'step', key: `thought-${thoughtIndex}`, kind: 'thinking', state: 'done', title: 'Penalaran', detail: thoughtText });
    thoughtActive = false;
    thoughtText = '';
    thoughtIndex += 1;
  }
  function emitAcpUsage(value: unknown) {
    if (!isRecord(value) && !(acpContextTokens > 0)) return;
    const usage = record(value);
    const uncachedTokens = numeric(usage.inputTokens ?? 0);
    const outputTokens = numeric(usage.outputTokens ?? 0);
    const cacheReadTokens = usage?.cachedReadTokens ?? usage?.cacheReadTokens;
    const cacheWriteTokens = usage?.cachedWriteTokens ?? usage?.cacheWriteTokens;
    const thinkingTokens = numeric(usage.thoughtTokens ?? usage?.thinkingTokens ?? 0);
    emit({
      type: 'usage',
      usageScope: 'turn',
      inputTokens: inclusiveInput(uncachedTokens, cacheReadTokens, cacheWriteTokens),
      outputTokens: Number.isFinite(outputTokens) ? outputTokens : 0,
      ...(finite(cacheReadTokens) && cacheReadTokens >= 0 ? { cacheReadTokens } : {}),
      ...(finite(cacheWriteTokens) && cacheWriteTokens >= 0 ? { cacheWriteTokens } : {}),
      ...(Number.isFinite(thinkingTokens) && thinkingTokens > 0 ? { thinkingTokens } : {}),
      ...(acpContextTokens > 0 ? { contextTokens: acpContextTokens } : {}),
      ...(acpContextWindow > 0 ? { contextWindow: acpContextWindow } : {}),
    });
  }
  function append(delta: string) {
    if (!delta) return;
    emit({ type: 'text', delta });
  }
  const call = (id: RpcId, method: string, params: CliRecord) => send({ id, method, params });
  const reply = (id: RpcId, result: CliRecord) => send({ id, result });
  const fail = (message: string) => {
    const rawMessage = message || (preset === 'ask' ? 'Agen tidak dapat memulai mode Tanya.' : 'Agen tidak dapat memulai sesi.');
    const code = isMissingSessionError(options.agent, rawMessage) ? MISSING_SESSION_CODE
      : isCliAuthError(options.agent, '', rawMessage) ? CLI_AUTH_CODE
        : 'EPROTO';
    emit({ type: 'error', code, message: sanitizeErrorMessage(rawMessage) });
    finish(done('error'));
  };
  // Like `codex exec`, an Auto worktree chat stays in the workspace sandbox and others run without one. Auto still asks
  // about commands that Codex's own rules guard (`rm -f`), which `never` rejects without any event, and
  // before a command leaves the sandbox.
  const auto = codex && preset === 'edit';
  const sandboxed = !auto || Boolean(options.protectWrites);
  const policy = { approvalPolicy: auto
    ? { granular: { sandbox_approval: sandboxed, rules: true, mcp_elicitations: false } } : 'on-request', approvalsReviewer: 'user' };
  const codexEvents = codex ? codexAppEvents({
    emit, tools, publishPlan, finish,
    fail: error => {
      const { message, codexErrorInfo } = record(error);
      for (const event of failureEvents('codex', { message, code: text(codexErrorInfo) || undefined }, 'EPROTO')) emit(event);
      finish(done('error'));
    },
    resolved(requestId) {
      const id = keyOf(requestId);
      if (pending.delete(id)) emit({ type: 'approval-resolved', id });
    },
    refused: item => {
      if (!auto || !sandboxed) return;
      const path = records(item.changes).map(change => text(change.path)).find(outsideWritable);
      if (path || item.status === 'declined') emit({ type: 'denied', tool: 'Perubahan file', write: true, path: path || text(records(item.changes)[0]?.path) });
    },
  }) : null;

  function start() {
    call('init', 'initialize', codex
      // The granular approval policy is part of the experimental API.
      ? { clientInfo: { name: 'stasiunai', title: 'StasiunAI', version: '0.1.2' }, ...(auto ? { capabilities: { experimentalApi: true } } : {}) }
      : { protocolVersion: 1, clientCapabilities: {} });
  }

  function begin() {
    stage = 'run';
    active = true;
    emit({ type: 'session', sessionId: session });
    if (codex) {
      const roots = [...new Set([cwd, ...(options.additionalDirs ?? []), options.artifactOutput].filter(Boolean))];
      call('run', 'turn/start', {
        threadId: session, cwd, ...policy, model, effort, input: [{ type: 'text', text: prompt }],
        sandboxPolicy: sandboxed ? { type: 'workspaceWrite', writableRoots: roots,
          networkAccess: options.networkAccess ?? auto } : { type: 'dangerFullAccess' },
      });
    } else call('run', 'session/prompt', { sessionId: session, prompt: [{ type: 'text', text: prompt }] });
  }

  function openThread(config: CliRecord) {
    stage = 'open';
    // `app-server` cannot skip the user's config.toml, so only the servers chosen in the app stay enabled.
    const names = Object.keys(record(config.mcp_servers));
    const allowed = new Set(options.serverNames ?? []);
    // Dotted keys switch off one server each. A `mcp_servers` table would replace the chosen servers from `-c`.
    const disabled = Object.fromEntries(names.filter(name => !allowed.has(name)).map(name => [`mcp_servers.${name}.enabled`, false]));
    call('open', sessionId ? 'thread/resume' : 'thread/start', {
      ...policy, cwd, model, sandbox: sandboxed ? 'workspace-write' : 'danger-full-access',
      ...(Object.keys(disabled).length ? { config: disabled } : {}), ...(sessionId ? { threadId: sessionId } : {}),
    });
  }

  function response({ id, error: wireError, result: wireResult }: CliRecord) {
    const result = record(wireResult);
    const error = record(wireError);
    if (id !== stage) return;
    // An older CLI without `config/read` still opens the thread, with the server list it already has.
    if (id === 'settings') {
      if (wireError) emit({ type: 'info', message: 'Versi Codex ini tidak dapat membaca konfigurasi, jadi server MCP pribadi ikut dimuat.' });
      return openThread(record(result.config));
    }
    if (wireError || !isRecord(wireResult)) return fail(/authentication required/i.test(text(error.message))
      ? 'Masuk ke akun CLI terlebih dahulu untuk melanjutkan.' : text(error?.message));
    if (id === 'init') {
      stage = 'open';
      if (codex) {
        send({ method: 'initialized' });
        stage = 'settings';
        call('settings', 'config/read', { cwd, includeLayers: false });
      } else {
        const mcpServers = options.servers ?? [];
        const capabilities = record(result.agentCapabilities);
        if (mcpServers.some(server => server.type === 'http') && !record(capabilities.mcpCapabilities).http) {
          return fail('ACP tidak mendukung server MCP HTTP yang aktif. Nonaktifkan server tersebut dahulu.');
        }
        if (fork && !record(capabilities.sessionCapabilities).fork && !record(capabilities.session_capabilities).fork) {
          return fail('Versi CLI Antigravity ini belum mendukung fork sesi untuk /btw.');
        }
        const method = fork ? 'session/fork' : sessionId ? 'session/load' : 'session/new';
        call('open', method, { cwd, mcpServers, sessionId });
      }
    } else if (id === 'open') {
      session = codex ? text(record(result.thread).id) : fork ? text(result.sessionId) : sessionId || text(result.sessionId);
      if (!text(session) || (!fork && sessionId && session !== sessionId)) return fail('ID sesi agen tidak cocok.');
      if (fork && session === sessionId) return fail('ACP gagal membuat fork sesi terpisah.');
      if (codexEvents) codexEvents.open(session);
      else {
        const optionsList = records(result.configOptions).filter(item => typeof item.id === 'string');
        const findOpt = (idOrCat: string) => optionsList.find(item => item.category === idOrCat || item.id === idOrCat);
        const hasVal = (cfg: CliRecord, val: string) => !Array.isArray(cfg.options) || records(cfg.options).some(opt => opt.value === val);
        const modelCfg = findOpt('model');
        if (model && modelCfg) {
          const base = model.replace(/-(?:low|medium|high|xhigh|max)$/i, '');
          const desired = hasVal(modelCfg, model) ? model : hasVal(modelCfg, base) ? base : '';
          if (desired && modelCfg.currentValue !== desired) configQueue.push({ configId: text(modelCfg.id), value: desired });
        }
        const thoughtCfg = findOpt('thought_level');
        if (thoughtCfg) {
          const rawEffort = effort === 'max' ? 'xhigh' : effort || model?.match(/-(low|medium|high|xhigh|max)$/i)?.[1]?.toLowerCase();
          const desiredThought = rawEffort === 'max' ? 'xhigh' : rawEffort;
          if (desiredThought && hasVal(thoughtCfg, desiredThought) && thoughtCfg.currentValue !== desiredThought) {
            configQueue.push({ configId: text(thoughtCfg.id), value: desiredThought });
          }
        }
        const modeCfg = findOpt('mode');
        // `auto` leaves the CLI sandbox without asking, so Tanya and write-limited Auto use the mode that asks.
        const desiredMode = preset === 'read' ? 'plan' : preset === 'edit' && !options.protectWrites ? 'auto' : 'default';
        if (modeCfg && hasVal(modeCfg, desiredMode) && modeCfg.currentValue !== desiredMode) {
          configQueue.push({ configId: text(modeCfg.id), value: desiredMode });
        }
        if (configQueue.length) {
          stage = 'config';
          return call('config', 'session/set_config_option', { sessionId: session, ...configQueue.shift() });
        }
        const models = record(result.models);
        if (model && !modelCfg && models.currentModelId !== model && array(models.availableModels).length) {
          stage = 'model';
          return call('model', 'session/set_model', { sessionId: session, modelId: model });
        }
        if (model && !modelCfg && models.currentModelId !== model) emit({ type: 'info', message: 'ACP memakai model bawaan sesi.' });
      }
      begin();
    } else if (id === 'config') {
      if (configQueue.length) return call('config', 'session/set_config_option', { sessionId: session, ...configQueue.shift() });
      begin();
    } else if (id === 'model') begin();
    else if (id === 'run' && codexEvents) {
      codexEvents.turnStarted(record(result.turn).id);
      stage = 'running';
    } else if (id === 'run') {
      finishThought();
      if (result.usage || acpContextTokens > 0) emitAcpUsage(result.usage);
      finish(done(result.stopReason === 'cancelled' ? 'stopped' : 'success'));
    }
  }

  function request(method: string, id: RpcId, p: CliRecord) {
    const key = keyOf(id);
    if (seenRequests.has(key)) return;
    seenRequests.add(key);
    let card: { tool: string; write: boolean; detail: string; sandboxExit?: SandboxExit };
    let decide: (allow: boolean) => CliRecord;
    const relevant = active && (codexEvents ? codexEvents.owns(p) : p.sessionId === session);
    if (codex && ['item/commandExecution/requestApproval', 'item/fileChange/requestApproval'].includes(method)) {
      const file = method.includes('fileChange');
      const item = tools.get(text(p.itemId));
      const command = text(p.command) || text(item?.command);
      const changes = item?.changes ?? p.changes;
      const grantRoot = text(p.grantRoot);
      const changePaths = records(changes).map(change => text(change.path)).filter(Boolean);
      const paths = changePaths.join('\n');
      const host = text(record(p.networkApprovalContext).host);
      if (!relevant || !(file ? paths || grantRoot : command || host)) return reply(id, { decision: 'decline' });
      if (options.protectWrites) {
        const targets = file ? [...changePaths, grantRoot].filter(Boolean) : [text(p.cwd), text(p.grantRoot)].filter(Boolean);
        const blockedPath = targets.find(outsideWritable);
        if (blockedPath) {
          emit({ type: 'denied', tool: file ? 'Perubahan file' : 'Perintah Codex', path: blockedPath, write: file });
          return reply(id, { decision: 'decline' });
        }
      }
      if (auto && (file || !options.protectWrites || !commandTargetsOutside(command, text(p.cwd) || cwd, writableRoots))) {
        return reply(id, { decision: 'accept' });
      }
      const exits = sandboxed && !file && Boolean(command) && !host;
      card = { tool: file ? 'Perubahan file' : 'Perintah Codex', write: file,
        detail: lines(file ? paths : command, host, p.cwd, p.grantRoot, p.reason,
          exits ? '' : 'Izin ini dapat melampaui sandbox folder kerja.'),
        ...(exits ? { sandboxExit: { command, cwd: text(p.cwd) || cwd } } : {}) };
      decide = allow => ({ decision: allow ? 'accept' : 'decline' });
    } else if (codex && method === 'item/permissions/requestApproval') {
      if (auto) {
        const perms = record(p.permissions);
        const fsPerms = record(perms.fileSystem ?? perms.filesystem);
        const writeRoots = array(fsPerms.write).map(text).filter(Boolean);
        const blockedPath = options.protectWrites ? writeRoots.find(outsideWritable) : undefined;
        if (!blockedPath) return reply(id, { permissions: perms, scope: 'turn' });
        emit({ type: 'denied', tool: 'Izin tambahan Codex', path: blockedPath, write: true });
        return reply(id, { permissions: {}, scope: 'turn' });
      }
      // A turn-wide grant outlives a single action. Never translate it into a one-click action.
      emit({ type: 'info', message: 'Izin tambahan untuk seluruh giliran ditolak. Tanya hanya menyetujui satu tindakan.' });
      return reply(id, { permissions: {}, scope: 'turn' });
    } else if (!codex && method === 'session/request_permission') {
      const tool = record(p.toolCall);
      const raw = record(tool.rawInput);
      const title = text(tool.title);
      const option = (kind: string) => text(records(p.options).find(item => item.kind === kind)?.optionId);
      const yes = option('allow_once');
      const no = option('reject_once');
      decide = allow => {
        const optionId = allow ? yes : no;
        return { outcome: optionId ? { outcome: 'selected', optionId } : { outcome: 'cancelled' } };
      };
      if (!relevant || !yes || !title) return reply(id, decide(false));
      const write = ['edit', 'delete', 'move'].includes(text(tool.kind));
      const command = text(raw.command) || text(raw.CommandLine);
      const locations = records(tool.locations).map(loc => text(loc.path)).filter(Boolean);
      const inputPaths = [raw.path, raw.file_path, raw.Path, raw.TargetFile, raw.AbsolutePath].map(text).filter(Boolean);
      const allPaths = [...new Set([...locations, ...inputPaths])];
      const execCwd = text(raw.cwd) || text(raw.Cwd);
      if (options.protectWrites) {
        const blockedPath = (write ? allPaths : [execCwd].filter(Boolean)).find(outsideWritable);
        if (blockedPath) {
          emit({ type: 'denied', tool: title, path: blockedPath, write });
          return reply(id, decide(false));
        }
      }
      if (preset === 'read') {
        if (isAcpWebTool(tool, write, command)) {
          if (options.networkAccess === true) return reply(id, decide(true));
          const denied = { type: 'denied', tool: title, path: allPaths[0], write: false, web: true } as const;
          emit(denied);
          return reply(id, decide(false));
        }
        if (options.mcpAccess === true && isAcpMcpTool(tool, write, command, allPaths, options.servers)) {
          return reply(id, decide(true));
        }
        emit({ type: 'denied', tool: title, path: allPaths[0], write });
        return reply(id, decide(false));
      }
      const exits = leavesAcpSandbox(raw.BypassSandbox);
      if (preset === 'edit' && (!exits || !options.protectWrites || !commandTargetsOutside(command, execCwd || cwd, writableRoots))) {
        return reply(id, decide(true));
      }
      card = { tool: title, write, detail: lines(command, allPaths.join('\n')),
        ...(exits ? { sandboxExit: { command, ...(execCwd ? { cwd: execCwd } : {}) } } : {}) };
    } else {
      return send({ id, error: { code: -32601, message: 'Permintaan tidak didukung.' } });
    }
    pending.set(key, allow => reply(id, decide(allow)));
    emit({ type: 'approval', id: key, ...card });
  }

  function notify(method: string, p: CliRecord) {
    if (!active) return; // ACP session/load replays earlier messages before its response.
    if (!codex) {
      if (method !== 'session/update' || p.sessionId !== session) return;
      const u = record(p.update);
      const content = record(u.content);
      if (u.sessionUpdate === 'agent_thought_chunk' && content.type === 'text') {
        const chunk = text(content.text);
        if (chunk) {
          thoughtActive = true;
          thoughtText += chunk;
          emit({ type: 'step', key: `thought-${thoughtIndex}`, kind: 'thinking', state: 'running', title: 'Penalaran', detail: thoughtText });
        }
      }
      if (u.sessionUpdate === 'agent_message_chunk' && content.type === 'text') {
        finishThought();
        background.advance();
        append(text(content.text));
      }
      if (u.sessionUpdate === 'plan') publishPlan(u.entries);
      if (u.sessionUpdate === 'usage_update') {
        if (finite(u.used) && u.used > 0) acpContextTokens = u.used;
        if (finite(u.size) && u.size > 0) acpContextWindow = u.size;
        const turnUsage = record(record(u._meta).antigravity).turnUsage;
        if (turnUsage || acpContextTokens > 0) emitAcpUsage(turnUsage);
      }
      if (['tool_call', 'tool_call_update'].includes(text(u.sessionUpdate)) && typeof u.toolCallId === 'string' && u.toolCallId) {
        finishThought();
        const id = u.toolCallId;
        const item = { ...tools.get(id), ...u };
        const raw = record(item.rawInput);
        tools.set(id, item);
        background.advance(id);
        if (item.name === 'update_steps') {
          if (item.status !== 'failed') publishPlan(raw.steps ?? record(item.args).steps);
          return;
        }
        const state = item.status === 'completed' ? 'done' : item.status === 'failed' ? 'error' : 'running';
        const mcp = acpMcpCall(item);
        const kind = mcp ? 'tool' : acpToolKind(item.kind);
        const commandDetail = text(raw.CommandLine) || text(raw.command);
        const output = records(item.content).map(part => text(record(part.content).text)).join('\n');
        const result = record(item.rawOutput);
        const exit = result.exitCode ?? result.exit_code;
        const info = mcp ? undefined : prCreationInfo(acpStepInfo(item), commandDetail, result.stdout ?? output,
          kind === 'command' && state === 'done' && (exit === undefined || exit === 0));
        emit(background.track(item, { ...step(kind, mcp ? toolLabel(mcp.tool) : text(item.title) || 'Alat',
          lines(commandDetail, output), state, info),
        key: id, ...(mcp ? { mcp } : {}) }));
      }
      return;
    }
    codexEvents?.notify(method, p);
  }

  function publishPlan(items: unknown) {
    const todos = normalizeTodos(items);
    const signature = JSON.stringify(todos);
    if (!todos?.length || signature === lastPlan) return;
    lastPlan = signature;
    emit(planStep(todos, session));
  }

  return {
    start,
    receive(value: unknown) {
      if (!isRecord(value)) return;
      const { id, method, params } = value;
      if (method === undefined) response(value);
      else if (typeof method === 'string' && (typeof id === 'string' || finite(id))) request(method, id, record(params));
      else if (typeof method === 'string' && id == null) notify(method, record(params));
    },
    answer(id: string, allow: unknown) {
      const decide = pending.get(id);
      if (!decide) return false;
      pending.delete(id);
      decide(allow === true);
      return true;
    },

    abandon: (reason: string) => codexEvents?.abandon(reason),
    /** Ask Codex to end the turn itself; a bare signal would orphan the commands it started. */
    interrupt() {
      const turnId = codexEvents?.turnId();
      if (session && turnId) call('stop', 'turn/interrupt', { threadId: session, turnId });
    },
  };
}
