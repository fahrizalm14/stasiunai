// MCP Apps metadata: which tools have a view, who may call them, and whether a resource may be rendered.
import { asList, field, isRecord, type Loose, str } from '../untrusted.js';
import { APP_MIME, McpError } from './protocol.js';

export const APP_HTML_LIMIT = 2 * 1024 * 1024;

/** Origins a view may reach. Only validated https origins survive `appCsp`. */
export interface AppCsp {
  connect: string[];
  resource: string[];
}

export interface AppResource {
  uri: string;
  html: string;
  csp: AppCsp;
  border: boolean;
}

/** `ui://` resource of a tool, including the deprecated flat key. Anything else counts as no view. */
export function appResourceUri(tool: unknown): string | null {
  const meta = field(tool, '_meta');
  const uri = str(field(field(meta, 'ui'), 'resourceUri')) || str(field(meta, 'ui/resourceUri'));
  return isAppUri(uri) ? uri : null;
}

export function isAppUri(uri: string): boolean {
  return uri.length <= 1024 && /^ui:\/\/[A-Za-z0-9._~-]+(?:\/[^\s\\\x00-\x1f]*)?$/.test(uri);
}

/** Tools without a visibility list are available to both the model and the view. */
export function toolVisibleTo(tool: unknown, audience: 'model' | 'app'): boolean {
  const visibility = field(field(field(tool, '_meta'), 'ui'), 'visibility');
  return Array.isArray(visibility) ? visibility.includes(audience) : true;
}

/** Keep plain https origins, optionally with one leading wildcard label. Everything else is dropped. */
export function safeOrigins(value: unknown): string[] {
  const origins = asList(value).filter((item): item is string => typeof item === 'string'
    && /^https:\/\/(?:\*\.)?[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+(?::\d{1,5})?$/i.test(item));
  return [...new Set(origins)].slice(0, 20);
}

function decode(content: Loose): string | null {
  if (typeof content.text === 'string') return content.text;
  if (typeof content.blob !== 'string' || content.blob.length > APP_HTML_LIMIT * 1.4) return null;
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(atob(content.blob), char => char.charCodeAt(0)));
  } catch { return null; }
}

/** Validate a resources/read result for one `ui://` URI before any of it reaches a frame. */
export function parseAppResource(uri: string, result: unknown): AppResource {
  const content = asList(field(result, 'contents')).find(item => isRecord(item) && item.uri === uri);
  if (!isAppUri(uri) || !isRecord(content)) throw new McpError('PROTOCOL', 'Sumber tampilan aplikasi tidak ditemukan.');
  if (str(content.mimeType).toLowerCase().replace(/\s+/g, '') !== APP_MIME) {
    throw new McpError('PROTOCOL', 'Jenis berkas tampilan aplikasi tidak didukung.');
  }
  const html = decode(content);
  if (!html?.trim()) throw new McpError('PROTOCOL', 'Tampilan aplikasi kosong atau rusak.');
  if (new TextEncoder().encode(html).length > APP_HTML_LIMIT) throw new McpError('PROTOCOL', 'Tampilan aplikasi terlalu besar.');
  const ui = field(content._meta, 'ui');
  const csp = field(ui, 'csp');
  return {
    uri, html, border: field(ui, 'prefersBorder') !== false,
    csp: { connect: safeOrigins(field(csp, 'connectDomains')), resource: safeOrigins(field(csp, 'resourceDomains')) },
  };
}
