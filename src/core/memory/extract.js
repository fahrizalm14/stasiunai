// Token-frugal memory extraction: one cheap-model call per conversation, only on new content.

import { containsSecret } from './secrets.js';
import { slugFor } from './scopes.js';

export const MIN_NEW_CHARS = 2500;
export const MAX_MESSAGE_CHARS = 1200;
export const MAX_TRANSCRIPT_CHARS = 8000;
export const MAX_PER_RUN = 5;

const SCOPE_RULES = 'global = about the user or how they like to work, true in every project (language, tone, tools they always use); '
  + 'project = decisions, conventions or constraints of this codebase; session = only relevant to this chat. When unsure, choose the narrower scope.';

// Static prefix first so the provider can cache it across runs; variable parts come last.
const COMMON = [
  'You extract durable memories from a chat transcript for a coding assistant.',
  'Only save facts that stay useful later: who the user is, how they like to work, decisions and constraints not visible in code. Skip anything derivable from code or git, one-off task details, and any secret, password, token or key.',
];
const RULES = {
  suggest: [...COMMON,
    `Return ONLY a JSON array (max ${MAX_PER_RUN}) of {"text":"one short sentence, same language as the chat","scope":"session|project|global"}. scope is only a suggestion shown to the user: ${SCOPE_RULES} Skip facts already listed as existing. Return [] if nothing qualifies.`,
  ].join('\n'),
  auto: [...COMMON,
    `Return ONLY a JSON array (max ${MAX_PER_RUN}) of {"text":"one short sentence, same language as the chat","scope":"session|project|global"}. Your scope decides where the memory is stored, so be strict: ${SCOPE_RULES} Skip facts already listed as existing. Return [] if nothing qualifies.`,
  ].join('\n'),
};

/** Small non-cryptographic hash (FNV-1a); runs in the browser too. @param {string} text */
function hashText(text) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193) >>> 0;
  return hash.toString(16);
}

/**
 * @param {{ text?: string, role?: string }[]} messages
 * @returns {string}
 */
function buildTranscript(messages) {
  const lines = messages
    .filter(m => (m.role === 'user' || m.role === 'assistant') && m.text?.trim())
    .map(m => `${m.role === 'user' ? 'U' : 'A'}: ${m.text.trim().slice(0, MAX_MESSAGE_CHARS)}`);
  let transcript = lines.join('\n');
  if (transcript.length > MAX_TRANSCRIPT_CHARS) transcript = transcript.slice(-MAX_TRANSCRIPT_CHARS);
  return transcript;
}

/** @param {string} output */
function parseOutput(output) {
  const start = output.indexOf('[');
  const end = output.lastIndexOf(']');
  if (start < 0 || end < start) return [];
  try {
    const parsed = JSON.parse(output.slice(start, end + 1));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/**
 * @param {{
 *   scopes: ReturnType<import('./scopes.js').createMemoryScopes>,
 *   runTask: (prompt: string) => Promise<string>,
 *   getMark: (conversationId: string) => Promise<string|null>,
 *   setMark: (conversationId: string, mark: string) => Promise<void>,
 * }} deps
 */
export function createExtractor({ scopes, runTask, getMark, setMark }) {
  return {
    /**
     * @param {string} conversationId
     * @param {{ id: string, role: string, text: string }[]} messages Whole conversation, oldest first.
     * @param {{ projectId?: string|null, mode?: 'suggest'|'auto', signal?: AbortSignal }} [context]
     *   'suggest': pending session memories awaiting approval. 'auto': saved active, in the scope the model chose.
     */
    async run(conversationId, messages, { projectId = null, mode = 'suggest', signal } = {}) {
      const mark = await getMark(conversationId);
      const at = mark ? messages.findIndex(m => m.id === mark.split('|')[0]) : -1;
      const fresh = at >= 0 ? messages.slice(at + 1) : messages;
      const transcript = buildTranscript(fresh);
      if (transcript.length < MIN_NEW_CHARS) return { saved: [], skipped: 'too-small' };

      const hash = hashText(transcript);
      if (mark?.endsWith(`|${hash}`)) return { saved: [], skipped: 'unchanged' };

      const session = scopes.session(conversationId);
      const lines = async store => (await store.list()).map(m => `- ${m.description}`);
      const existing = [
        ...await lines(scopes.global),
        ...(projectId ? await lines(scopes.project(projectId)) : []),
        ...(await session.list()).map(item => `- ${item.text}`),
      ].join('\n') || '(none)';
      const prompt = `${RULES[mode === 'auto' ? 'auto' : 'suggest']}\n\nExisting:\n${existing}\n\nTranscript:\n${transcript}`;
      const items = parseOutput(await runTask(prompt, signal)).slice(0, MAX_PER_RUN);

      const saved = [];
      for (const item of items) {
        if (signal?.aborted) return { saved: [], skipped: 'cancelled' };
        const text = String(item?.text ?? item?.description ?? '').trim();
        if (!text || containsSecret(item)) continue;
        const hint = item.scope === 'global' || (item.scope === 'project' && projectId) ? item.scope : null;
        try {
          const result = mode === 'auto'
            ? await saveAuto(text, hint)
            : await session.add(text, { status: 'pending', origin: 'auto', suggestedScope: hint }).then(r => ({ ...r, scope: 'session', conversationId }));
          if (result && (result.action === 'created' || result.action === 'updated')) saved.push(result);
        } catch { /* invalid item or session full: skip it, keep the rest */ }
      }

      /** Store in the model's scope; a full scope falls back to the narrower one. */
      async function saveAuto(text, scope) {
        const targets = scope === 'global' ? ['global', 'project', 'session'] : scope === 'project' ? ['project', 'session'] : ['session'];
        for (const target of targets) {
          try {
            if (target === 'session') {
              const result = await session.add(text, { status: 'active', origin: 'auto' });
              return { ...result, scope: 'session', conversationId };
            }
            if (target === 'project' && !projectId) continue;
            const store = target === 'global' ? scopes.global : scopes.project(projectId);
            const result = await store.put({
              name: slugFor(text), type: target === 'global' ? 'user' : 'project',
              description: text.slice(0, 140), body: text, origin: 'auto', source: conversationId, created: Date.now(),
            }, { keepExisting: true });
            return { ...result, scope: target, projectId };
          } catch (error) {
            if (!/penuh|batas/i.test(String(error?.message))) throw error;
          }
        }
        return null;
      }
      if (signal?.aborted) return { saved: [], skipped: 'cancelled' };
      await setMark(conversationId, `${messages.at(-1).id}|${hash}`);
      return { saved, skipped: null };
    },
  };
}
