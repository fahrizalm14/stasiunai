// Commands and subagents that Codex app-server keeps running after the turn that started them.
import { step } from './common.js';

const text = value => typeof value === 'string' ? value : '';

/** @param {(event: any) => void} emit @param {() => void} onChange Called after a tracked task ends. */
export function createCodexBackground(emit, onChange) {
  /** @type {Map<string, any>} */
  const commands = new Map();
  /** @type {Map<string, {generation: number, running: boolean, detail: string, answer: string}>} */
  const agents = new Map();

  function publishAgent(id, state) {
    const agent = agents.get(id);
    agent.running = state === 'running';
    emit({ ...step('tool', 'Subagen', agent.answer || agent.detail, state), background: true,
      key: agent.generation > 1 ? `subagent:${id}:${agent.generation}` : `subagent:${id}` });
    if (!agent.running) onChange();
  }

  function startAgent(id, detail) {
    if (!text(id)) return;
    const agent = agents.get(id);
    if (agent?.running) {
      if (detail && detail !== agent.detail) {
        agent.detail = detail;
        publishAgent(id, 'running');
      }
      return;
    }
    // A finished step never runs again, so a reused agent gets a new row.
    agents.set(id, { generation: (agent?.generation ?? 0) + 1, running: true, detail: detail || agent?.detail || '', answer: '' });
    publishAgent(id, 'running');
  }

  function endAgent(id, state, detail = '') {
    const agent = agents.get(id);
    if (!agent?.running) return;
    if (detail) agent.answer = detail;
    publishAgent(id, state);
  }

  return {
    get size() {
      return [...commands.values()].filter(command => command.background).length
        + [...agents.values()].filter(agent => agent.running).length;
    },
    knows: id => agents.has(id),

    /** Emit a command step, keeping its background mark until it ends. @param {any} event */
    command(event) {
      const background = commands.get(event.key)?.background;
      const next = background ? { ...event, background: true } : event;
      if (event.state === 'running') commands.set(event.key, next);
      else commands.delete(event.key);
      emit(next);
      if (background && event.state !== 'running') onChange();
    },

    /** Mark commands still running while the agent does something else, or once its turn has ended. @param {string} [currentKey] */
    release(currentKey) {
      for (const [key, command] of commands) {
        if (key === currentKey || command.background) continue;
        const next = { ...command, background: true };
        commands.set(key, next);
        emit(next);
      }
    },

    /** Close every row still running, because its process is about to end. @param {string} reason */
    abandon(reason) {
      for (const [key, command] of [...commands]) this.command({ ...command, key, state: 'error', detail: [command.detail, reason].filter(Boolean).join('\n\n') });
      for (const id of agents.keys()) endAgent(id, 'error', reason);
    },

    /** Handle items about subagents, from the main thread or a nested one. Returns whether the item was one. @param {any} item */
    item(item) {
      if (item?.type === 'subAgentActivity') {
        if (item.kind === 'started') startAgent(item.agentThreadId, text(item.agentPath));
        else if (item.kind === 'completed') endAgent(item.agentThreadId, 'done');
        else if (item.kind === 'interrupted') endAgent(item.agentThreadId, 'error');
        return true;
      }
      if (item?.type !== 'collabAgentToolCall') return false;
      if (item.tool === 'spawnAgent' && item.status !== 'failed') {
        for (const id of item.receiverThreadIds ?? []) if (!agents.has(id) || agents.get(id).running) startAgent(id, text(item.prompt));
      }
      for (const [id, agent] of Object.entries(item.agentsStates ?? {})) {
        if (agent?.status === 'completed') endAgent(id, 'done', text(agent.message));
        else if (['interrupted', 'errored', 'shutdown', 'notFound'].includes(agent?.status)) endAgent(id, 'error', text(agent.message));
      }
      return true;
    },

    /** Follow the thread of a known subagent. @param {string} method @param {any} params */
    notify(method, { threadId, item, turn }) {
      if (method === 'turn/started') startAgent(threadId, '');
      else if (method === 'item/completed' && item?.type === 'agentMessage') {
        if (text(item.text)) agents.get(threadId).answer = item.text;
      } else if (method === 'item/started' || method === 'item/completed') this.item(item);
      else if (method === 'turn/completed') {
        endAgent(threadId, turn?.status === 'completed' ? 'done' : 'error', text(turn?.error?.message));
      }
    },
  };
}
