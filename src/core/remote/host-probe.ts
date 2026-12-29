// Finds out whether this page is served by a StasiunAI Remote host.
export interface RemoteHostInfo { hostId?: string; hostName?: string }

/** `absent`: another server answered. `unreachable`: no usable answer, so the host may still be there. */
export type RemoteProbe =
  | { status: 'found'; host: RemoteHostInfo }
  | { status: 'absent' }
  | { status: 'unreachable' };

export interface RemoteProbeOptions {
  timeoutMs: number;
  attempts?: number;
  retryDelayMs?: number;
  fetchFn?: (url: string, init: RequestInit) => Promise<Response>;
}

async function probeOnce(origin: string, timeoutMs: number, fetchFn: NonNullable<RemoteProbeOptions['fetchFn']>): Promise<RemoteProbe> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchFn(`${origin}/remote/health`, { method: 'GET', cache: 'no-store', signal: controller.signal });
    // The tunnel answers with a 5xx while the app on the Mac is closed.
    if (res.status >= 500 || res.status === 429) return { status: 'unreachable' };
    if (!res.ok || !(res.headers.get('content-type') ?? '').includes('application/json')) return { status: 'absent' };
    const body = await res.json() as Record<string, unknown> | null;
    if (body?.ok !== true || body.service !== 'stasiunai-remote') return { status: 'absent' };
    return {
      status: 'found',
      host: {
        ...(typeof body.hostId === 'string' ? { hostId: body.hostId } : {}),
        ...(typeof body.hostName === 'string' ? { hostName: body.hostName } : {}),
      },
    };
  } catch {
    return { status: 'unreachable' };
  } finally {
    clearTimeout(timer);
  }
}

export async function probeRemoteHost(origin: string, options: RemoteProbeOptions): Promise<RemoteProbe> {
  const { timeoutMs, attempts = 1, retryDelayMs = 1_000, fetchFn = (url, init) => fetch(url, init) } = options;
  for (let attempt = 1; ; attempt++) {
    const result = await probeOnce(origin, timeoutMs, fetchFn);
    if (result.status !== 'unreachable' || attempt >= attempts) return result;
    await new Promise(resolve => setTimeout(resolve, retryDelayMs));
  }
}
