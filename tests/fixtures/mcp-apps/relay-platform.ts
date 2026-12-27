import type { Platform, ProcessHandle } from '../../../src/platform/contract.js';
import { mockExecResult, mockProcessHandle } from '../../platform/mock.js';

interface Pipe {
  handle: ProcessHandle;
  output: (data: string) => void;
  exit: () => void;
}

function pipe(send: (data: string) => void, close: () => void): Pipe {
  let output: ((data: string) => void) | undefined;
  let exit: (() => void) | undefined;
  let stopped = false;
  return {
    handle: mockProcessHandle({
      onOutput(channel, listener) { if (channel === 'stdout') output = listener; },
      onExit(listener) { exit = () => listener(0, null); },
      async write(data) { queueMicrotask(() => send(data)); },
      async end() { if (!stopped) close(); },
      async kill() { if (!stopped) close(); },
    }),
    output: data => output?.(data),
    exit: () => { if (!stopped) { stopped = true; exit?.(); } },
  };
}

/** In-process stand-in for nc's socket bytes in adapter and DOM tests. The hub, relay and stdio codecs are real. */
export function withRelayPipes(platform: Platform): Platform {
  const listeners = new Map<string, Pipe & { accept: (peer: Pipe) => void }>();
  const proc = platform.proc;
  return {
    ...platform,
    proc: {
      run(command, args, options) {
        const path = args.at(-1) ?? '';
        if (command === '/bin/test' && args[0] === '-S') return Promise.resolve(mockExecResult({ code: listeners.has(path) ? 0 : 1 }));
        if (command === '/bin/rm' && args[0] === '-f' && path.endsWith('.sock')) {
          listeners.delete(path);
          return Promise.resolve(mockExecResult());
        }
        return proc.run(command, args, options);
      },
      spawn(command, args, options) {
        if (command !== '/usr/bin/nc') return proc.spawn(command, args, options);
        const path = args.at(-1) ?? '';
        if (args[0] === '-l') {
          let peer: Pipe | undefined;
          const listener = pipe(data => peer?.output(data), () => {
            if (listeners.get(path) === holder) listeners.delete(path);
            listener.exit();
            peer?.exit();
          });
          const holder = { ...listener, accept: (client: Pipe) => { peer = client; } };
          listeners.set(path, holder);
          return listener.handle;
        }
        const listener = listeners.get(path);
        if (!listener) throw new Error('Missing simulated socket listener');
        listeners.delete(path);
        const client = pipe(data => listener.output(data), () => { void listener.handle.kill('SIGTERM'); });
        listener.accept(client);
        return client.handle;
      },
    },
  };
}
