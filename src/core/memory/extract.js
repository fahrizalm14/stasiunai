// Token-frugal memory extraction: one cheap-model call per conversation, only on new content.

import { MEMORY_TYPES } from './format.js';

export const MIN_NEW_CHARS = 600;
export const MAX_MESSAGE_CHARS = 1200;
export const MAX_TRANSCRIPT_CHARS = 8000;
export const MAX_PER_RUN = 5;
const SECRET_RE = /(sk-[A-Za-z0-9_-]{12,}|ghp_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{12,}|(?:password|passwd|secret|token|api[_-]?key)\s*[:=]\s*\S+|-----BEGIN [A-Z ]*PRIVATE KEY-----)/i;

// Static prefix first so the provider can cache it across runs; variable parts come last.
const RULES = [
  'You extract durable memories from a chat transcript for a coding assistant.',
  `Types: ${MEMORY_TYPES.join(', ')}. user = who the user is; feedback = how to work with them; project = ongoing goals/constraints not visible in code; reference = pointers to external resources.`,
  'Only save facts that stay useful in future conversations. Skip anything derivable from code or git, one-off task details, and any secret, password, token or key.',
  `Return ONLY a JSON array (max ${MAX_PER_RUN}) of {"scope":"global|project","name":"kebab-case-slug","type":"...","description":"one line","body":"short fact with why and how to apply"}. scope=global only for facts true across all projects (who the user is, how they like to work); anything about this codebase or its decisions is project. When unsure, use project. Reuse an existing name to update it. Return [] if nothing qualifies.`,
].join('\n');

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
 *   sync?: { markDirty(): void },
 *   runTask: (prompt: string) => Promise<string>,
 *   getMark: (conversationId: string) => Promise<string|null>,
 *   setMark: (conversationId: string, mark: string) => Promise<void>,
 * }} deps
 */
export function createExtractor({ scopes, sync, runTask, getMark, setMark }) {
  return {
    /**
     * @param {string} conversationId
     * @param {{ id: string, role: string, text: string }[]} messages Whole conversation, oldest first.
     * @param {{ projectId?: string|null }} [context] Without a project, everything is stored globally.
     */
    async run(conversationId, messages, { projectId = null } = {}) {
      const mark = await getMark(conversationId);
      const at = mark ? messages.findIndex(m => m.id === mark.split('|')[0]) : -1;
      const fresh = at >= 0 ? messages.slice(at + 1) : messages;
      const transcript = buildTranscript(fresh);
      if (transcript.length < MIN_NEW_CHARS) return { saved: [], skipped: 'too-small' };

      const hash = hashText(transcript);
      if (mark?.endsWith(`|${hash}`)) return { saved: [], skipped: 'unchanged' };

      const global = scopes.global;
      const project = projectId ? scopes.project(projectId) : null;
      const names = async store => (await store.list()).map(m => m.name).join(', ') || '(none)';
      const existing = `global: ${await names(global)}${project ? `; project: ${await names(project)}` : ''}`;
      const prompt = `${RULES}\n\nExisting names: ${existing}\n\nTranscript:\n${transcript}`;
      const items = parseOutput(await runTask(prompt)).slice(0, MAX_PER_RUN);

      const saved = [];
      let globalChanged = false;
      for (const item of items) {
        if (SECRET_RE.test(JSON.stringify(item))) continue;
        try {
          const toProject = project && item.scope !== 'global';
          const result = await (toProject ? project : global).put(item);
          if (result.action === 'unchanged') continue;
          saved.push({ ...result, scope: toProject ? 'project' : 'global' });
          if (!toProject) globalChanged = true;
        } catch { /* invalid item or store full: skip it, keep the rest */ }
      }
      if (globalChanged) sync?.markDirty();
      await setMark(conversationId, `${messages.at(-1).id}|${hash}`);
      return { saved, skipped: null };
    },
  };
}
