// Stored views. The HTML is kept once per content in `~/.stasiunai/apps`; a step only stores its hash.
import type { Platform } from '../../platform/contract.js';
import { decodeFileText, readBoundedFile } from '../scoped-files.js';
import type { AppSnapshot } from '../types.js';
import { field, isRecord, str } from '../untrusted.js';
import { APP_HTML_LIMIT, safeOrigins } from './apps.js';
import type { HubCall } from './hub.js';

/** Results above this stay out of the chat history. The agent's text result is not affected. */
export const SNAPSHOT_LIMIT = 256 * 1024;
const HASH = /^[0-9a-f]{64}$/;

/** Revalidate stored view metadata before it reaches the frame or its permission prompts. */
export function restoreSnapshot(value: unknown): AppSnapshot | undefined {
  if (!isRecord(value)) return;
  const server = str(value.server);
  const tool = str(value.tool);
  const title = str(value.title);
  if (!server || !tool || !title) return;
  const base = { server, tool, title };
  if (typeof value.error === 'string' && value.error) return { ...base, error: value.error };
  const html = str(value.html);
  if (!HASH.test(html)) return;
  return {
    ...base, html,
    ...(typeof value.connectorId === 'string' ? { connectorId: value.connectorId } : {}),
    ...(typeof value.session === 'string' ? { session: value.session } : {}),
    ...(isRecord(value.args) ? { args: value.args } : {}),
    ...(isRecord(value.result) ? { result: value.result } : {}),
    border: value.border !== false,
    csp: {
      connect: safeOrigins(field(value.csp, 'connect')),
      resource: safeOrigins(field(value.csp, 'resource')),
    },
  };
}

async function hash(text: string): Promise<string> {
  const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
  return [...bytes].map(byte => byte.toString(16).padStart(2, '0')).join('');
}

async function viewPath(platform: Platform, id: string): Promise<string> {
  return `${await platform.fs.home()}/.stasiunai/apps/${id}.html`;
}

export function toolTitle(tool: { name: string; title?: unknown; annotations?: unknown }): string {
  const title = typeof tool.title === 'string' ? tool.title.trim() : '';
  return (title || tool.name.replace(/[_-]+/g, ' ')).slice(0, 80);
}

export async function saveSnapshot(platform: Platform, call: HubCall): Promise<AppSnapshot> {
  const base = { server: call.server, tool: call.tool.name, title: toolTitle(call.tool) };
  if (JSON.stringify([call.args, call.result]).length > SNAPSHOT_LIMIT) {
    return { ...base, error: 'Hasil alat terlalu besar untuk tampilan interaktif.' };
  }
  const id = await hash(call.resource.html);
  const path = await viewPath(platform, id);
  if (!await platform.fs.exists(path)) {
    await platform.fs.mkdirp(path.slice(0, path.lastIndexOf('/')));
    await platform.fs.writeText(path, call.resource.html);
  }
  return {
    ...base, ...(call.connectorId === undefined ? {} : { connectorId: call.connectorId }),
    session: call.session, args: call.args, result: call.result, html: id,
    csp: call.resource.csp, border: call.resource.border,
  };
}

/** HTML of a stored view. The hash is checked again because the file can be changed outside the app. */
export async function readSnapshotHtml(platform: Platform, id: string): Promise<string> {
  if (!HASH.test(id)) throw new Error('Tampilan tersimpan tidak valid.');
  const html = decodeFileText((await readBoundedFile(platform, await viewPath(platform, id), APP_HTML_LIMIT)).base64);
  if (await hash(html) !== id) throw new Error('Tampilan tersimpan sudah berubah.');
  return html;
}
