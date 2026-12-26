export function memoryTransport() {
  let handlers;
  let socket;
  const url = new URL('http://127.0.0.1:31999/');
  const server = {
    url, port: 31999,
    stop() { socket?.client.close(); },
  };
  function request(path, headers = {}, method) {
    return new Request(new URL(path, url), { method, headers: { Host: url.host, ...headers } });
  }
  return {
    serve(options) {
      handlers = options;
      return server;
    },
    fetch(path, headers, method) { return handlers.fetch(request(path, headers, method), server); },
    WebSocket: class extends EventTarget {
      readyState = 0;
      constructor(endpoint) {
        super();
        queueMicrotask(async () => {
          const response = await handlers.fetch(request(endpoint, { Origin: url.origin }), {
            ...server,
            upgrade: (_, { data }) => {
              this.readyState = 1;
              socket = {
                data, client: this, readyState: 1,
                send: message => queueMicrotask(() => this.dispatchEvent(new MessageEvent('message', { data: message }))),
              };
              handlers.websocket.open(socket);
              this.dispatchEvent(new Event('open'));
              return true;
            },
          });
          if (response) this.close();
        });
      }
      send(message) { queueMicrotask(() => handlers.websocket.message(socket, message)); }
      close() {
        this.readyState = 3;
        if (socket) {
          socket.readyState = 3;
          handlers.websocket.close(socket);
        }
        this.dispatchEvent(new Event('close'));
      }
    },
  };
}
