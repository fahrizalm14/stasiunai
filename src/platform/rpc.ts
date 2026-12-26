// Shared RPC pieces for hosts that serve another page: the dev bridge (WebSocket) and the Tauri session host (relay).
import type { KillSignal } from './contract.js';

export type RpcHandler = (id: number, ...args: unknown[]) => unknown;
export type RpcMethods = Record<string, RpcHandler>;
export type RpcSend = (message: unknown) => void;

const KILL_SIGNALS = new Set<string>(['SIGTERM', 'SIGKILL', 'SIGINT', 'SIGHUP']);

export function rpcError(code: string, message: string) {
  return Object.assign(new Error(message), { code });
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function errorCode(error: unknown): string | undefined {
  return isRecord(error) && typeof error.code === 'string' ? error.code : undefined;
}

export function requireString(value: unknown, label: string): string {
  if (typeof value !== 'string') throw rpcError('EINVAL', `${label} harus berupa teks.`);
  return value;
}

export function requireStringArray(value: unknown, label: string): string[] {
  if (!Array.isArray(value) || value.some(item => typeof item !== 'string')) {
    throw rpcError('EINVAL', `${label} harus berupa daftar teks.`);
  }
  return value;
}

export function requireSafeInt(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
    throw rpcError('EINVAL', `${label} harus berupa bilangan bulat.`);
  }
  return value;
}

export function optionalKillSignal(value: unknown): KillSignal | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !KILL_SIGNALS.has(value)) {
    throw rpcError('EINVAL', 'Sinyal proses tidak valid.');
  }
  return value as KillSignal;
}

/** Answer one JSON request. Malformed messages are ignored; `seen` rejects an ID that is still in use. */
export async function answerRpc(raw: string, methods: RpcMethods, seen: Set<number>, send: RpcSend) {
  let request: unknown;
  try {
    request = JSON.parse(raw);
  } catch {
    return;
  }
  if (!isRecord(request)) return;
  const { id, method, args } = request;
  if (typeof id !== 'number' || !Number.isSafeInteger(id) || !Array.isArray(args)) return;
  const fail = (error: unknown) => send({ id, error: {
    message: isRecord(error) && typeof error.message === 'string' ? error.message : String(error),
    code: errorCode(error),
  } });
  if (seen.has(id)) {
    fail(rpcError('EINVAL', 'ID panggilan sudah digunakan.'));
    return;
  }
  seen.add(id);
  try {
    if (typeof method !== 'string' || !Object.hasOwn(methods, method)) {
      throw rpcError('ENOSYS', 'Metode bridge tidak tersedia.');
    }
    send({ id, result: await methods[method](id, ...args) });
  } catch (error) {
    fail(error);
  } finally {
    seen.delete(id);
  }
}
