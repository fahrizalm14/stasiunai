import type { Server } from 'bun';

interface MemoryServerSocket {
  data: unknown;
  client: EventTarget & { close: () => void };
  readyState: number;
  send: (message: string) => void;
}

interface MemoryServer {
  url: URL;
  port: number;
  stop: () => void;
  upgrade: (request: Request, options: { data: unknown }) => boolean;
}

interface MemoryServeHandlers {
  fetch: (request: Request, server: MemoryServer) => Response | undefined | Promise<Response | undefined>;
  websocket: {
    open: (socket: MemoryServerSocket) => void;
    message: (socket: MemoryServerSocket, message: string | Buffer) => void;
    close: (socket: MemoryServerSocket) => void;
  };
}

export function memoryTransport() {
  let handlers: MemoryServeHandlers | undefined;
  const sockets = new Set<MemoryServerSocket>();
  const url = new URL('http://127.0.0.1:31999/');
  const server = {
    url, port: 31999,
    stop() {
      for (const socket of [...sockets]) socket.client.close();
    },
  };
  function request(path: string | URL, headers: Record<string, string> = {}, method?: string) {
    return new Request(new URL(path, url), { method, headers: { Host: url.host, ...headers } });
  }
  const activeHandlers = () => {
    if (!handlers) throw new Error('memoryTransport.serve must be called before handling requests.');
    return handlers;
  };
  const serve = <T>(options: unknown): Server<T> => {
    handlers = options as MemoryServeHandlers;
    return server as unknown as Server<T>;
  };
  return {
    serve,
    fetch(path: string | URL, headers?: Record<string, string>, method?: string) {
      return activeHandlers().fetch(request(path, headers, method), server as MemoryServer);
    },
    WebSocket: class extends EventTarget {
      readyState = 0;
      #socket: MemoryServerSocket | undefined;
      constructor(endpoint: string | URL) {
        super();
        queueMicrotask(async () => {
          const current = activeHandlers();
          const response = await current.fetch(request(endpoint, { Origin: url.origin }), {
            ...server,
            upgrade: (_req: Request, { data }: { data: unknown }) => {
              this.readyState = 1;
              const nextSocket: MemoryServerSocket = {
                data, client: this, readyState: 1,
                send: message => queueMicrotask(() => this.dispatchEvent(new MessageEvent('message', { data: message }))),
              };
              this.#socket = nextSocket;
              sockets.add(nextSocket);
              current.websocket.open(nextSocket);
              this.dispatchEvent(new Event('open'));
              return true;
            },
          });
          if (response) this.close();
        });
      }
      send(message: string) {
        const current = this.#socket;
        if (!current) return;
        queueMicrotask(() => activeHandlers().websocket.message(current, message));
      }
      close() {
        this.readyState = 3;
        if (this.#socket) {
          const current = this.#socket;
          this.#socket = undefined;
          sockets.delete(current);
          current.readyState = 3;
          activeHandlers().websocket.close(current);
        }
        this.dispatchEvent(new Event('close'));
      }
    } as unknown as typeof globalThis.WebSocket,
  };
}
