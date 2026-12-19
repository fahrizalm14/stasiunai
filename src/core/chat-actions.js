import { planPermissionRange } from './permission-block.js';
import { containsSecret } from './memory/secrets.js';

export const MEMORY_ACTION_INSTRUCTION = 'For an explicit memory request only, ask if the target or scope is unclear. '
  + 'Otherwise end with a fenced stasiunai-memory block containing JSON {action,scope,target?,text?}. '
  + 'Actions: add, edit, remove. Scopes: session, project, global. Use exact name or existing text as target; use text for add/edit. Await the app result before claiming success.';

export const PLAN_DOCUMENT_INSTRUCTION = 'Only if asked to save a plan document, end with its Markdown in a fenced '
  + 'stasiunai-plan-document block. The app saves plan.md. Use a longer fence if the document contains code fences.';

/** Recognize a complete final action outside other Markdown fences. */
export function readChatAction(text, partial = false) {
  if (!text.includes('stasiunai-')) return null;
  const actionKind = /^stasiunai-(?:memory|plan-document)$/;
  const limit = planPermissionRange(text)?.[0] ?? text.length;
  let offset = 0;
  let fence;
  for (const line of text.slice(0, limit).split('\n')) {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line.trimEnd());
    if (marker && !fence) {
      fence = { marker: marker[1], kind: marker[2].trim(), start: offset, body: offset + line.length + 1 };
    } else if (marker && fence && marker[1].startsWith(fence.marker) && !marker[2]) {
      if (!text.slice(offset + line.length, limit).trim() && actionKind.test(fence.kind)) {
        return { kind: fence.kind, start: fence.start, body: text.slice(fence.body, offset).trim() };
      }
      fence = null;
    }
    offset += line.length + 1;
  }
  return partial && fence && actionKind.test(fence.kind) ? { kind: fence.kind, start: fence.start, body: '' } : null;
}

export function parseMemoryRequest(body) {
  let request;
  try { request = body.length <= 2400 ? JSON.parse(body) : null; } catch { /* Invalid payload. */ }
  const { action, scope, target, text } = request ?? {};
  const field = value => typeof value === 'string' && value.trim() && value.length <= 500 && !containsSecret(value);
  if (!['add', 'edit', 'remove'].includes(action) || !['session', 'project', 'global'].includes(scope)
    || (action !== 'add' && !field(target)) || (action !== 'remove' && !field(text))) {
    throw new Error('Permintaan memori tidak valid atau memuat data sensitif.');
  }
  return { action, scope, ...(action === 'add' ? {} : { target: target.trim() }),
    ...(action === 'remove' ? {} : { text: text.trim() }) };
}
