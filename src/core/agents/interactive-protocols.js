// Single-turn RPC clients. The process owner runs the handshake exactly once, including across UI reloads.
import { normalizeTodos, planStep } from '../plans.js';
import { isInsidePath, normalizeAbsolutePath } from '../scoped-files.js';
import { agyStepInfo, codexAppItemInfo } from '../step-info.js';
import { isMissingSessionError, MISSING_SESSION_CODE } from './missing-session.js';
import { inclusiveInput } from './agy-usage.js';
import { step } from './common.js';
import { compactStep } from './context-limit.js';

const text = value => typeof value === 'string' ? value : '';
const lines = (...items) => items.map(text).filter(Boolean).join('\n');
const done = status => ({ type: 'done', status });
const keyOf = id => typeof id + ':' + id;
const ACP_WEB_TOOL_RE = /^(?:web_?fetch|web_?search|read_url(?:_content)?|search_web|fetch_?url|http_?get)$/i;
const ACP_WEB_TITLE_RE = /\b(?:search[ _-]web|web[ _-]search|web[ _-]fetch|read[ _-]url|fetch[ _-]url)\b/i;
const ACP_BUILTIN_NON_MCP_RE = /^(?:read_file|write_file|edit_file|write_to_file|replace_file_content|multi_replace_file_content|run_command|manage_task|update_steps|send_message|schedule|invoke_subagent|define_subagent|manage_subagents|run_workflow|swarm|ask_question|exit_plan_mode|search_web|read_url(?:_content)?)$/i;

function isAcpWebTool(tool, write, command) {
  if (write || command || tool.kind === 'execute') return false;
  if (tool.kind === 'fetch') return true;
  const title = text(tool.title).trim();
  return ACP_WEB_TOOL_RE.test(title) || ACP_WEB_TITLE_RE.test(title);
}

function isAcpMcpTool(tool, write, command, allPaths, servers) {
  if (!servers?.length || write || command || tool.kind === 'execute' || allPaths.length) return false;
  const title = text(tool.title).trim();
  if (!title || ACP_BUILTIN_NON_MCP_RE.test(title)) return false;
  if (/^mcp[_:/-]/i.test(title) || tool._meta?.mcp || tool._meta?.serverName) return true;
  const names = servers.map(s => text(s?.name)).filter(Boolean);
  if (names.some(name => new RegExp(`(?:^|[\\s(:/])${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:$|[\\s):/._-])`, 'i').test(title))) {
    return true;
  }
  return !tool.kind || tool.kind === 'other' || tool.kind === 'tool';
}

function acpToolKind(kind) {
  if (kind === 'execute') return 'command';
  if (['edit', 'delete', 'move', 'read', 'search'].includes(kind)) return 'file';
  if (kind === 'think') return 'thinking';
  return 'tool';
}

/** @returns {any} */
function acpStepInfo(item) {
  const command = text(item.rawInput?.CommandLine) || text(item.rawInput?.command);
  if (item.kind === 'execute') return command ? { op: 'command', command: command.slice(0, 400) } : undefined;
  const path = (Array.isArray(item.locations) ? item.locations.map(loc => text(loc?.path)).find(Boolean) : '')
    || text(item.rawInput?.TargetFile) || text(item.rawInput?.AbsolutePath)
    || text(item.rawInput?.Path) || text(item.rawInput?.path) || text(item.rawInput?.file_path);
  if (item.kind === 'read') return path ? { op: 'read', path } : undefined;
  if (item.kind === 'search') return path ? { op: 'search', path } : undefined;
  if (item.kind === 'delete') return path ? { op: 'delete', path } : undefined;
  if (['edit', 'move'].includes(item.kind)) {
    const raw = item.rawInput;
    if (raw && typeof raw === 'object') {
      const hasEdit = Array.isArray(raw.ReplacementChunks) || Array.isArray(raw.Edits)
        || Object.hasOwn(raw, 'TargetContent') || Object.hasOwn(raw, 'ReplacementContent')
        || Object.hasOwn(raw, 'Target') || Object.hasOwn(raw, 'Replacement');
      const hasCreate = !hasEdit && (Object.hasOwn(raw, 'CodeContent') || Object.hasOwn(raw, 'Content'));
      if (hasCreate || hasEdit) {
        const fromRaw = agyStepInfo(hasCreate ? 'write' : 'edit', raw);
        if (fromRaw) return fromRaw;
      }
    }
    return path ? { op: 'edit', path } : undefined;
  }
  return agyStepInfo(text(item.title) || text(item.kind), item.rawInput);
}

export function interactiveProtocol(options, send, emit, finish) {
  const codex = options.agent === 'codex';
  const { sessionId, cwd, prompt, model, effort } = options;
  const fork = !codex && Boolean(options.sideChat && sessionId);
  const preset = options.permission === 'read-only' || options.permission === 'read' ? 'read'
    : options.permission === 'workspace-write' || options.permission === 'edit' || options.permission === 'full' ? 'edit'
      : 'ask';
  const baseRoot = normalizeAbsolutePath(cwd);
  const writableRoots = [cwd, options.artifactOutput].map(normalizeAbsolutePath).filter(Boolean);
  function outsideWritable(target) {
    const raw = text(target).trim();
    if (!raw || !writableRoots.length) return false;
    const resolved = normalizeAbsolutePath(raw.startsWith('/') ? raw : baseRoot ? `${baseRoot}/${raw}` : '');
    if (!resolved) return true;
    return !writableRoots.some(root => resolved === root || isInsidePath(root, resolved));
  }
  const pending = new Map();
  const tools = new Map();
  let active = false;
  let session;
  let turn;
  let stage = 'init';
  let configQueue = [];
  let outputLength = 0;
  let acpContextTokens = 0;
  let acpContextWindow = 0;
  let thoughtIndex = 0;
  let thoughtActive = false;
  let thoughtText = '';
  const seenRequests = new Set();
  function finishThought() {
    if (!thoughtActive) return;
    emit({ type: 'step', key: `thought-${thoughtIndex}`, kind: 'thinking', state: 'done', title: 'Penalaran', detail: thoughtText });
    thoughtActive = false;
    thoughtText = '';
    thoughtIndex += 1;
  }
  function emitAcpUsage(usage) {
    if (!usage && !(acpContextTokens > 0)) return;
    const uncachedTokens = Number(usage?.inputTokens ?? 0);
    const outputTokens = Number(usage?.outputTokens ?? 0);
    const cacheReadTokens = usage?.cachedReadTokens ?? usage?.cacheReadTokens;
    const cacheWriteTokens = usage?.cachedWriteTokens ?? usage?.cacheWriteTokens;
    const thinkingTokens = Number(usage?.thoughtTokens ?? usage?.thinkingTokens ?? 0);
    emit({
      type: 'usage',
      usageScope: 'turn',
      inputTokens: inclusiveInput(uncachedTokens, cacheReadTokens, cacheWriteTokens),
      outputTokens: Number.isFinite(outputTokens) ? outputTokens : 0,
      ...(Number.isFinite(cacheReadTokens) && cacheReadTokens >= 0 ? { cacheReadTokens } : {}),
      ...(Number.isFinite(cacheWriteTokens) && cacheWriteTokens >= 0 ? { cacheWriteTokens } : {}),
      ...(Number.isFinite(thinkingTokens) && thinkingTokens > 0 ? { thinkingTokens } : {}),
      ...(acpContextTokens > 0 ? { contextTokens: acpContextTokens } : {}),
      ...(acpContextWindow > 0 ? { contextWindow: acpContextWindow } : {}),
    });
  }
  function append(delta) {
    if (!delta) return;
    outputLength += delta.length;
    emit({ type: 'text', delta });
  }
  const call = (id, method, params) => send({ id, method, params });
  const reply = (id, result) => send({ id, result });
  const fail = message => {
    const textMessage = message || (preset === 'ask' ? 'Agen tidak dapat memulai mode Tanya.' : 'Agen tidak dapat memulai sesi.');
    const code = isMissingSessionError(options.agent, textMessage) ? MISSING_SESSION_CODE : 'EPROTO';
    emit({ type: 'error', code, message: textMessage });
    finish(done('error'));
  };
  const policy = { approvalPolicy: 'on-request', approvalsReviewer: 'user' };

  function start() {
    call('init', 'initialize', codex
      ? { clientInfo: { name: 'stasiunai', title: 'StasiunAI', version: '0.1.0' } }
      : { protocolVersion: 1, clientCapabilities: {} });
  }

  function begin() {
    stage = 'run';
    active = true;
    emit({ type: 'session', sessionId: session });
    if (codex) {
      call('run', 'turn/start', {
        threadId: session, cwd, ...policy, model, effort, input: [{ type: 'text', text: prompt }],
        sandboxPolicy: { type: 'workspaceWrite', writableRoots: [cwd, options.artifactOutput].filter(Boolean), networkAccess: options.networkAccess === true },
      });
    } else call('run', 'session/prompt', { sessionId: session, prompt: [{ type: 'text', text: prompt }] });
  }

  function response({ id, error, result }) {
    if (id !== stage) return;
    if (error || !result) return fail(/authentication required/i.test(error?.message)
      ? 'Masuk ke akun CLI terlebih dahulu untuk melanjutkan.' : text(error?.message));
    if (id === 'init') {
      stage = 'open';
      if (codex) {
        send({ method: 'initialized' });
        call('open', sessionId ? 'thread/resume' : 'thread/start', {
          ...policy, cwd, model, sandbox: 'workspace-write', ...(sessionId ? { threadId: sessionId } : {}),
        });
      } else {
        const mcpServers = options.servers ?? [];
        if (mcpServers.some(server => server.type === 'http') && !result.agentCapabilities?.mcpCapabilities?.http) {
          return fail('ACP tidak mendukung server MCP HTTP yang aktif. Nonaktifkan server tersebut dahulu.');
        }
        if (fork && !result.agentCapabilities?.sessionCapabilities?.fork && !result.agentCapabilities?.session_capabilities?.fork) {
          return fail('Versi CLI Antigravity ini belum mendukung fork sesi untuk /btw.');
        }
        const method = fork ? 'session/fork' : sessionId ? 'session/load' : 'session/new';
        call('open', method, { cwd, mcpServers, sessionId });
      }
    } else if (id === 'open') {
      session = codex ? result.thread?.id : fork ? result.sessionId : sessionId || result.sessionId;
      if (!text(session) || (!fork && sessionId && session !== sessionId)) return fail('ID sesi agen tidak cocok.');
      if (fork && session === sessionId) return fail('ACP gagal membuat fork sesi terpisah.');
      if (!codex) {
        const optionsList = Array.isArray(result.configOptions) ? result.configOptions : [];
        const findOpt = (idOrCat) => optionsList.find(item => item.category === idOrCat || item.id === idOrCat);
        const hasVal = (cfg, val) => !Array.isArray(cfg?.options) || cfg.options.some(opt => opt.value === val);
        const modelCfg = findOpt('model');
        if (model && modelCfg) {
          const base = model.replace(/-(?:low|medium|high|xhigh|max)$/i, '');
          const desired = hasVal(modelCfg, model) ? model : hasVal(modelCfg, base) ? base : '';
          if (desired && modelCfg.currentValue !== desired) configQueue.push({ configId: modelCfg.id, value: desired });
        }
        const thoughtCfg = findOpt('thought_level');
        if (thoughtCfg) {
          const rawEffort = effort === 'max' ? 'xhigh' : effort || model?.match(/-(low|medium|high|xhigh|max)$/i)?.[1]?.toLowerCase();
          const desiredThought = rawEffort === 'max' ? 'xhigh' : rawEffort;
          if (desiredThought && hasVal(thoughtCfg, desiredThought) && thoughtCfg.currentValue !== desiredThought) {
            configQueue.push({ configId: thoughtCfg.id, value: desiredThought });
          }
        }
        const modeCfg = findOpt('mode');
        const desiredMode = preset === 'read' ? 'plan' : preset === 'edit' ? 'auto' : '';
        if (modeCfg && desiredMode && hasVal(modeCfg, desiredMode) && modeCfg.currentValue !== desiredMode) {
          configQueue.push({ configId: modeCfg.id, value: desiredMode });
        }
        if (configQueue.length) {
          stage = 'config';
          return call('config', 'session/set_config_option', { sessionId: session, ...configQueue.shift() });
        }
        if (model && !modelCfg && result.models?.currentModelId !== model && result.models?.availableModels?.length) {
          stage = 'model';
          return call('model', 'session/set_model', { sessionId: session, modelId: model });
        }
        if (model && !modelCfg && result.models?.currentModelId !== model) emit({ type: 'info', message: 'ACP memakai model bawaan sesi.' });
      }
      begin();
    } else if (id === 'config') {
      if (configQueue.length) return call('config', 'session/set_config_option', { sessionId: session, ...configQueue.shift() });
      begin();
    } else if (id === 'model') begin();
    else if (id === 'run' && codex) {
      turn = result.turn?.id;
      stage = 'running';
    } else if (id === 'run') {
      finishThought();
      if (result.usage || acpContextTokens > 0) emitAcpUsage(result.usage);
      finish(done(result.stopReason === 'cancelled' ? 'stopped' : 'success'));
    }
  }

  /** @param {{method: string, id: any, params?: any}} message */
  function request({ method, id, params: p = {} }) {
    const key = keyOf(id);
    if (seenRequests.has(key)) return;
    seenRequests.add(key);
    let card;
    let decide;
    const relevant = active && (codex ? p.threadId === session && (!turn || p.turnId === turn) : p.sessionId === session);
    if (codex && ['item/commandExecution/requestApproval', 'item/fileChange/requestApproval'].includes(method)) {
      const file = method.includes('fileChange');
      const item = tools.get(p.itemId);
      const command = text(p.command) || text(item?.command);
      const changes = item?.changes ?? p.changes;
      const changePaths = Array.isArray(changes) ? changes.map(change => text(change.path)).filter(Boolean) : [];
      const paths = changePaths.join('\n');
      const host = text(p.networkApprovalContext?.host);
      if (!relevant || !(file ? paths || p.grantRoot : command || host)) return reply(id, { decision: 'decline' });
      if (options.protectWrites) {
        const targets = file ? [...changePaths, text(p.grantRoot)].filter(Boolean) : [text(p.cwd), text(p.grantRoot)].filter(Boolean);
        const blockedPath = targets.find(outsideWritable);
        if (blockedPath) {
          emit({ type: 'denied', tool: file ? 'Perubahan file' : 'Perintah Codex', path: blockedPath, write: file });
          return reply(id, { decision: 'decline' });
        }
      }
      card = { tool: file ? 'Perubahan file' : 'Perintah Codex', write: file,
        detail: lines(file ? paths : command, host, p.cwd, p.grantRoot, p.reason, 'Izin ini dapat melampaui sandbox folder kerja.') };
      decide = allow => ({ decision: allow ? 'accept' : 'decline' });
    } else if (codex && method === 'item/permissions/requestApproval') {
      // A turn-wide grant outlives a single action. Never translate it into a one-click action.
      emit({ type: 'info', message: 'Izin tambahan untuk seluruh giliran ditolak. Tanya hanya menyetujui satu tindakan.' });
      return reply(id, { permissions: {}, scope: 'turn' });
    } else if (!codex && method === 'session/request_permission') {
      const tool = p.toolCall ?? {};
      const option = kind => p.options?.find(item => item.kind === kind)?.optionId;
      const yes = option('allow_once');
      const no = option('reject_once');
      decide = allow => {
        const optionId = allow ? yes : no;
        return { outcome: optionId ? { outcome: 'selected', optionId } : { outcome: 'cancelled' } };
      };
      if (!relevant || !yes || !text(tool.title)) return reply(id, decide(false));
      const write = ['edit', 'delete', 'move'].includes(tool.kind);
      const command = text(tool.rawInput?.command) || text(tool.rawInput?.CommandLine);
      const locations = Array.isArray(tool.locations) ? tool.locations.map(loc => text(loc?.path)).filter(Boolean) : [];
      const inputPaths = [tool.rawInput?.path, tool.rawInput?.file_path, tool.rawInput?.Path, tool.rawInput?.TargetFile, tool.rawInput?.AbsolutePath].map(text).filter(Boolean);
      const allPaths = [...new Set([...locations, ...inputPaths])];
      const execCwd = text(tool.rawInput?.cwd) || text(tool.rawInput?.Cwd);
      if (options.protectWrites) {
        const blockedPath = (write ? allPaths : [execCwd].filter(Boolean)).find(outsideWritable);
        if (blockedPath) {
          emit({ type: 'denied', tool: tool.title, path: blockedPath, write });
          return reply(id, decide(false));
        }
      }
      if (preset === 'read') {
        if (isAcpWebTool(tool, write, command)) {
          if (options.networkAccess === true) return reply(id, decide(true));
          emit({ type: 'denied', tool: tool.title, path: allPaths[0], write: false, web: true });
          return reply(id, decide(false));
        }
        if (options.mcpAccess === true && isAcpMcpTool(tool, write, command, allPaths, options.servers)) {
          return reply(id, decide(true));
        }
        emit({ type: 'denied', tool: tool.title, path: allPaths[0], write });
        return reply(id, decide(false));
      }
      if (preset === 'edit') return reply(id, decide(true));
      card = { tool: tool.title, write, detail: lines(command, allPaths.join('\n')) };
    } else {
      return send({ id, error: { code: -32601, message: 'Permintaan tidak didukung.' } });
    }
    pending.set(key, allow => reply(id, decide(allow)));
    emit({ type: 'approval', id: key, ...card });
  }

  function notify(method, p) {
    if (!active) return; // ACP session/load replays earlier messages before its response.
    if (!codex) {
      if (method !== 'session/update' || p.sessionId !== session) return;
      const u = p.update ?? {};
      if (u.sessionUpdate === 'agent_thought_chunk' && u.content?.type === 'text') {
        const chunk = text(u.content.text);
        if (chunk) {
          thoughtActive = true;
          thoughtText += chunk;
          emit({ type: 'step', key: `thought-${thoughtIndex}`, kind: 'thinking', state: 'running', title: 'Penalaran', detail: thoughtText });
        }
      }
      if (u.sessionUpdate === 'agent_message_chunk' && u.content?.type === 'text') {
        finishThought();
        append(text(u.content.text));
      }
      if (u.sessionUpdate === 'plan') publishPlan(u.entries);
      if (u.sessionUpdate === 'usage_update') {
        if (Number.isFinite(u.used) && u.used > 0) acpContextTokens = u.used;
        if (Number.isFinite(u.size) && u.size > 0) acpContextWindow = u.size;
        if (u._meta?.antigravity?.turnUsage || acpContextTokens > 0) emitAcpUsage(u._meta?.antigravity?.turnUsage);
      }
      if (['tool_call', 'tool_call_update'].includes(u.sessionUpdate) && u.toolCallId) {
        finishThought();
        const item = { ...tools.get(u.toolCallId), ...u };
        tools.set(item.toolCallId, item);
        const state = ({ completed: 'done', failed: 'error' })[item.status] || 'running';
        const kind = acpToolKind(item.kind);
        const info = acpStepInfo(item);
        const commandDetail = text(item.rawInput?.CommandLine) || text(item.rawInput?.command);
        emit({ ...step(kind, text(item.title) || 'Alat',
          lines(commandDetail, item.content?.map(part => text(part.content?.text)).join('\n')), state, info),
        key: item.toolCallId });
      }
      return;
    }
    if (p.threadId !== session || (turn && p.turnId && p.turnId !== turn)) return;
    if (method === 'turn/started' && !turn) turn = p.turn?.id;
    if (method === 'serverRequest/resolved') {
      const id = keyOf(p.requestId);
      if (pending.delete(id)) emit({ type: 'approval-resolved', id });
    }
    if (method === 'turn/plan/updated') publishPlan(p.plan);
    if (method === 'thread/tokenUsage/updated' && p.tokenUsage?.total) {
      const usage = p.tokenUsage.total;
      const { last, modelContextWindow } = p.tokenUsage;
      emit({ type: 'usage', inputTokens: usage.inputTokens, outputTokens: usage.outputTokens,
        cacheReadTokens: usage.cachedInputTokens,
        // Reasoning is part of the cumulative key used to locate this turn in the rollout.
        ...(usage.reasoningOutputTokens > 0 ? { thinkingTokens: usage.reasoningOutputTokens } : {}),
        ...(last?.inputTokens > 0 ? { contextTokens: last.inputTokens } : {}),
        ...(modelContextWindow > 0 ? { contextWindow: modelContextWindow } : {}),
      });
    }
    if (method === 'item/agentMessage/delta') {
      const item = tools.get(p.itemId) ?? {};
      item.streamed = (item.streamed ?? '') + text(p.delta);
      tools.set(p.itemId, item);
      append(text(p.delta));
    }
    if (method === 'item/started' || method === 'item/completed') {
      const item = p.item;
      if (!item?.id) return;
      const complete = method === 'item/completed';
      const previous = tools.get(item.id);
      tools.set(item.id, item);
      if (item.type === 'agentMessage') {
        if (!complete && outputLength) append('\n');
        item.offset = previous?.offset ?? outputLength;
        if (item.phase === 'final_answer') emit({ type: 'text', delta: '', answerOffset: item.offset });
        if (complete && item.text && item.text.startsWith(previous?.streamed || '')) {
          const delta = item.text.slice(previous?.streamed?.length || 0);
          append(delta);
        }
        return;
      }
      if (item.type === 'contextCompaction') {
        emit(compactStep(item.id, { state: complete ? 'done' : 'running' }));
        return;
      }
      const kind = ({ commandExecution: 'command', fileChange: 'file', mcpToolCall: 'tool', webSearch: 'tool', reasoning: 'thinking' })[item.type];
      if (!kind) return;
      const failed = ['failed', 'declined'].includes(item.status) || Boolean(item.exitCode);
      const info = codex ? codexAppItemInfo(item) : undefined;
      const state = complete ? failed ? 'error' : 'done' : 'running';
      const title = text(item.command || item.tool) || (kind === 'file' ? 'Perubahan file' : kind === 'thinking' ? 'Penalaran' : 'Alat');
      const detail = lines(item.aggregatedOutput, item.query, item.changes?.map(change => change.path).join('\n'));
      emit({ ...step(kind, title, detail, state, info), key: item.id });
    }
    if (method === 'turn/completed' && (!turn || p.turn?.id === turn)) {
      if (p.turn?.status === 'failed') return fail(text(p.turn.error?.message));
      finish(done(p.turn?.status === 'interrupted' ? 'stopped' : 'success'));
    }
  }

  function publishPlan(items) {
    const todos = normalizeTodos(items);
    if (todos?.length) emit(planStep(todos, session));
  }

  return {
    start,
    receive(message) {
      if (!message.method) response(message);
      else if (message.id != null) request(message);
      else notify(message.method, message.params ?? {});
    },
    answer(id, allow) {
      const decide = pending.get(id);
      if (!decide) return false;
      pending.delete(id);
      decide(allow === true);
      return true;
    },

  };
}
