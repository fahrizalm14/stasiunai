// Persistent sessions in the Tauri app. A hidden page owns the agent processes and the interactive protocol
// state, so reloading the visible page never stops a turn. The two pages talk through a native relay, using the
// same requests and events as the dev bridge.
import { createBridgePlatform, type BridgePlatform } from './bridge.js';
import { mcpClient } from './mcp-host.js';
import { answerRpc, rpcError } from './rpc.js';
import { sessionMethods, type SessionHost } from './session-host.js';
import type { HostPlatform } from './sessions.js';

export interface Relay {
  /** Receive message batches in order. `PEER` arrives each time the other page connects, including after a reload. */
  listen: (onMessages: (messages: string[]) => void) => Promise<void>;
  /** Rejects when the other page is not connected. */
  send: (messages: string[]) => Promise<void>;
}

export const PEER = 'peer';
const HOST_TIMEOUT_MS = 10_000;

/** Keep order and join messages that pile up while an earlier batch is on its way. */
function createOutbox(relay: Relay, onError: (error: unknown) => void) {
  let waiting: string[] = [];
  let sending = false;
  return async (message: string) => {
    waiting.push(message);
    if (sending) return;
    sending = true;
    try {
      while (waiting.length) await relay.send(waiting.splice(0));
    } catch (error) {
      waiting = [];
      onError(error);
    } finally {
      sending = false;
    }
  };
}

/** Each UI connection tags its messages, so late output for a page that is gone never reaches the next one. */
function untag(message: string): [tag: string, body: string] {
  const split = message.indexOf(' ');
  return [message.slice(0, split), message.slice(split + 1)];
}

/** Host side: serve `sessions` to all connected UI clients keyed by tag. */
export function serveRelaySessions(relay: Relay, sessions: SessionHost): Promise<void> {
  const clients = new Map<string, { answer: (body: string) => void; detach: () => void }>();
  const send = createOutbox(relay, () => disconnectAll());

  function disconnectAll() {
    for (const client of clients.values()) client.detach();
    clients.clear();
  }

  function connect(tag: string) {
    const seen = new Set<number>();
    const reply = (message: unknown) => {
      if (clients.has(tag)) void send(`${tag} ${JSON.stringify(message)}`);
    };
    const { methods, detachAll } = sessionMethods(sessions, reply);
    const entry = { detach: detachAll, answer: (body: string) => void answerRpc(body, methods, seen, reply) };
    clients.set(tag, entry);
    return entry;
  }

  return relay.listen(messages => {
    for (const message of messages) {
      if (message === PEER) {
        disconnectAll();
        continue;
      }
      const [tag, body] = untag(message);
      const client = clients.get(tag) ?? connect(tag);
      client.answer(body);
    }
  });
}

/** UI side: the same session API as the bridge. A restarted host ends the open handles with an error. */
export function createRelaySessions(relay: Relay, { timeout = HOST_TIMEOUT_MS } = {}): Required<Pick<HostPlatform, 'sessions' | 'mcp'>> {
  let hostReady = false;
  let socket: RelaySocket | null = null;
  let platform: BridgePlatform | null = null;

  /** The part of WebSocket that the bridge client uses. */
  class RelaySocket extends EventTarget {
    readyState = 0;
    readonly tag = crypto.randomUUID();
    #post = createOutbox(relay, () => this.close());
    #timer = setTimeout(() => this.close(), timeout);

    constructor() {
      super();
      socket = this;
      if (hostReady) queueMicrotask(() => this.open());
    }

    open() {
      if (this.readyState !== 0) return;
      clearTimeout(this.#timer);
      this.readyState = 1;
      this.dispatchEvent(new Event('open'));
    }

    send(body: string) {
      if (this.readyState !== 1) throw rpcError('ECONNRESET', 'Host sesi tidak terhubung.');
      void this.#post(`${this.tag} ${body}`);
    }

    receive(message: string) {
      const [tag, data] = untag(message);
      if (tag === this.tag && this.readyState === 1) this.dispatchEvent(new MessageEvent('message', { data }));
    }

    close() {
      if (this.readyState === 3) return;
      clearTimeout(this.#timer);
      this.readyState = 3;
      if (socket === this) socket = platform = null;
      this.dispatchEvent(new Event('close'));
    }
  }

  void relay.listen(messages => {
    for (const message of messages) {
      if (message !== PEER) socket?.receive(message);
      else {
        hostReady = true;
        if (socket?.readyState === 1) socket.close();
        else socket?.open();
      }
    }
  }).catch(() => socket?.close());

  const connected = () => platform ??= createBridgePlatform({
    url: 'http://relay.invalid/', token: '', WebSocket: RelaySocket as unknown as typeof WebSocket,
  });
  const current = () => connected().sessions;
  return {
    sessions: {
      start: (...args) => current().start(...args),
      attach: (...args) => current().attach(...args),
      status: turnId => current().status(turnId),
      list: () => current().list(),
      kill: (turnId, signal) => current().kill(turnId, signal),
      subscribe: listener => current().subscribe?.(listener) ?? (() => {}),
    },
    mcp: mcpClient(method => (...args) => (connected().mcp[method] as (...values: unknown[]) => Promise<unknown>)(...args)),
  };
}
