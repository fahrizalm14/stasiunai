// Agent switch: build the first message of a new (or returning) agent session from a compact,
// rolling summary. Token-frugal by construction: summaries are incremental, reused when nothing
// changed, and an agent that still holds its own session only hears what it missed.

/** @typedef {import('./store/handoffs.js').Handoff} Handoff */
/** @typedef {{ id: string, role: string, agent?: string|null, text: string, steps?: {kind?: string, title?: string, detail?: string, state?: string}[] }} Msg */

export const MAX_MESSAGE_CHARS = 800;
export const MAX_TAIL_MESSAGE_CHARS = 600;
export const MAX_TRANSCRIPT_CHARS = 6000;
export const MIN_SUMMARY_CHARS = 800;
export const MAX_SUMMARY_CHARS = 1800;
export const MAX_FILES = 15;
export const COMPACT_TAIL_MESSAGES = 5;

const SWITCH_PREAMBLE = '[Konteks percakapan sebelumnya dengan agen lain. Hanya latar belakang; jangan dibalas, lanjutkan pesan pengguna di bawah.]';
const RETURN_PREAMBLE = '[Yang terjadi selama kamu tidak aktif di percakapan ini, ditangani agen lain. Hanya latar belakang; jangan dibalas.]';
export const COMPACT_PREAMBLE = '[Konteks percakapan sebelumnya yang dipadatkan. Hanya latar belakang; jangan dibalas, lanjutkan pesan pengguna di bawah.]';
const SEPARATOR = '\n\n---\n';
const FILES_LINE = '\nFile diubah: ';

// Static prefix first so provider caches can reuse it between summaries.
const RULES = [
  'Summarize a coding chat for another assistant that will continue it. Be terse, plain text, same language as the chat.',
  'Use exactly these headings: "Tujuan:", "Keputusan:", "Sisa pekerjaan:". Max 8 short bullet lines in total.',
  'Do not list changed files (added separately). Never include secrets, tokens, or passwords.',
  'If a previous summary is given, update it with the new messages instead of starting over.',
].join('\n');

/** @param {Msg[]} messages */
function transcriptOf(messages) {
  const lines = messages
    .filter(m => (m.role === 'user' || m.role === 'assistant') && m.text?.trim())
    .map(m => `${m.role === 'user' ? 'U' : 'A'}: ${condenseMessage(m.text, MAX_MESSAGE_CHARS)}`);
  const text = lines.join('\n');
  return text.length > MAX_TRANSCRIPT_CHARS ? text.slice(-MAX_TRANSCRIPT_CHARS) : text;
}

/**
 * Changed files are read straight from recorded steps: free, exact, no model tokens.
 * @param {Msg[]} messages
 */
export function changedFiles(messages) {
  const seen = new Set();
  for (const message of messages) {
    for (const step of message.steps ?? []) {
      if (step.kind !== 'file' || step.state === 'error') continue;
      const label = String(step.detail || step.title || '').split('\n')[0].trim().slice(0, 120);
      if (label) seen.add(label);
    }
  }
  return [...seen].slice(-MAX_FILES);
}

/** No-model fallback when the cheap model fails: last user asks plus the last answer. */
function extractiveSummary(messages) {
  const users = messages.filter(m => m.role === 'user' && m.text?.trim());
  const lastAnswer = messages.findLast(m => m.role === 'assistant' && m.text?.trim());
  const lines = ['Tujuan:', ...users.slice(-3).map(m => `- ${m.text.trim().replace(/\s+/g, ' ').slice(0, 200)}`)];
  if (lastAnswer) lines.push('Keputusan:', `- Jawaban terakhir: ${lastAnswer.text.trim().replace(/\s+/g, ' ').slice(0, 300)}`);
  return lines.join('\n');
}

/**
 * Unfinished checklist items from the latest recorded plan step (zero model tokens).
 * @param {Msg[]} messages
 */
export function openPlanItems(messages) {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const steps = messages[i].steps ?? [];
    for (let j = steps.length - 1; j >= 0; j -= 1) {
      const todos = steps[j]?.info?.todos;
      if (Array.isArray(todos) && todos.length) {
        return todos
          .filter(item => item?.status !== 'completed' && item?.text)
          .slice(0, 8)
          .map(item => `${item.status === 'in_progress' ? '[~]' : '[ ]'} ${String(item.text).trim().slice(0, 140)}`);
      }
    }
  }
  return [];
}

/**
 * Condense a long message by keeping its start (40%), middle (25%), and end (35%)
 * so goals, key middle details, and final conclusions survive within a strict budget.
 * @param {string} text
 * @param {number} [maxChars]
 * @returns {string}
 */
export function condenseMessage(text, maxChars = MAX_TAIL_MESSAGE_CHARS) {
  const clean = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (clean.length <= maxChars) return clean;
  const sep = ' … ';
  const budget = Math.max(30, maxChars - sep.length * 2);
  const headLen = Math.floor(budget * 0.4);
  const midLen = Math.floor(budget * 0.25);
  const tailLen = budget - headLen - midLen;
  const midStart = Math.max(headLen, Math.floor((clean.length - midLen) / 2));
  const head = clean.slice(0, headLen).trimEnd();
  const mid = clean.slice(midStart, midStart + midLen).trim();
  const tail = clean.slice(clean.length - tailLen).trimStart();
  return `${head}${sep}${mid}${sep}${tail}`;
}

/**
 * Last N conversational messages condensed (head + middle + tail) for a compacted session tail.
 * @param {Msg[]} messages
 * @param {number} [limit]
 */
export function tailTranscript(messages, limit = COMPACT_TAIL_MESSAGES) {
  const chat = messages.filter(m => (m.role === 'user' || m.role === 'assistant') && m.text?.trim());
  return chat
    .slice(-Math.max(1, limit))
    .map(m => `${m.role === 'user' ? 'U' : 'A'}: ${condenseMessage(m.text, MAX_TAIL_MESSAGE_CHARS)}`)
    .join('\n');
}

/**
 * @param {{
 *   store: { listMessages(id: string): Promise<Msg[]>, getLastAgentSession(id: string, agent: string): Promise<object|null>,
 *            getLatestHandoff(id: string, kind: Handoff['kind']): Promise<Handoff|null>, addHandoff(input: object): Promise<Handoff> },
 *   memoryContext?: (conversationId: string, projectId: string|null) => Promise<string>,
 *   runTask: (prompt: string) => Promise<string>,
 * }} deps
 */
export function createHandoffService({ store, memoryContext, runTask }) {
  /** @param {Msg[]} fresh @param {string} base @param {Msg[]} [fileHistory] */
  async function summarize(fresh, base, fileHistory = fresh) {
    const transcript = transcriptOf(fresh);
    let body = '';
    if (transcript) {
      if (!base && transcript.length < MIN_SUMMARY_CHARS) {
        body = extractiveSummary(fresh);
      } else {
        try {
          const prompt = `${RULES}\n\n${base ? `Previous summary:\n${base}\n\n` : ''}New messages:\n${transcript}`;
          body = String(await runTask(prompt)).trim().slice(0, MAX_SUMMARY_CHARS);
        } catch { body = ''; }
        if (!body) {
          const recent = extractiveSummary(fresh);
          body = base ? `${base.slice(0, MAX_SUMMARY_CHARS - recent.length - 2)}\n\n${recent}` : recent;
        }
      }
    } else {
      body = base;
    }
    const files = changedFiles(fileHistory);
    return files.length ? `${body}${FILES_LINE}${files.join(', ')}` : body;
  }

  return {
    /**
     * @param {{ conversationId: string, toAgent: string, toModel?: string|null, fromAgent?: string|null,
     *           prompt: string, projectId?: string|null }} input
     * @returns {Promise<{ prompt: string, resume: boolean, handoff: Handoff|null }>}
     */
    // Memory is only sent when a session starts (new chat or agent switch); a resumed session
    // already holds it in its own history, so resending would only break provider caches.
    async prepare({ conversationId, toAgent, toModel = null, fromAgent = null, prompt, projectId = null, contextForTurn = memoryContext }) {
      const messages = (await store.listMessages(conversationId)).filter(m => m.text?.trim() || m.steps?.length);
      const lastId = messages.at(-1)?.id;
      const existing = await store.getLastAgentSession(conversationId, toAgent);

      if (existing) {
        const lastOwn = messages.findLastIndex(m => m.role === 'assistant' && m.agent === toAgent);
        const missed = messages.slice(lastOwn + 1);
        if (!missed.length || !lastId) return { prompt, resume: true, handoff: null };
        const summary = await summarize(missed, '');
        const handoff = await store.addHandoff({ conversationId, kind: 'return', fromAgent, toAgent, toModel, summary, uptoMessageId: lastId });
        return { prompt: `${RETURN_PREAMBLE}\n${summary}${SEPARATOR}${prompt}`, resume: true, handoff };
      }

      const memory = contextForTurn ? await contextForTurn(conversationId, projectId) : '';
      if (!lastId) return { prompt: memory ? `${memory}${SEPARATOR}${prompt}` : prompt, resume: false, handoff: null };

      const base = await store.getLatestHandoff(conversationId, 'switch');
      const at = base ? messages.findIndex(m => m.id === base.uptoMessageId) : -1;
      const fresh = at >= 0 ? messages.slice(at + 1) : messages;
      // Nothing new since the last summary: reuse it verbatim, zero model tokens.
      const summary = base && at >= 0 && !fresh.length
        ? base.summary
        : await summarize(fresh, at >= 0 ? base.summary.split(FILES_LINE)[0] : '', messages);
      const handoff = await store.addHandoff({ conversationId, kind: 'switch', fromAgent, toAgent, toModel, summary, uptoMessageId: lastId });
      const parts = [memory, `${SWITCH_PREAMBLE}\n${summary}`, prompt].filter(Boolean);
      return { prompt: parts.join(SEPARATOR), resume: false, handoff };
    },

    /**
     * Compact an active session into: rolling summary + zero-token structured state + last N messages.
     * @param {{ conversationId: string, previousSummary?: string, previousUptoId?: string|null,
     *           cwd?: string, tailCount?: number }} input
     */
    async compact({ conversationId, previousSummary = '', previousUptoId = null, cwd = '', tailCount = COMPACT_TAIL_MESSAGES }) {
      const messages = (await store.listMessages(conversationId)).filter(m => m.text?.trim() || m.steps?.length);
      if (!messages.length) return null;
      const lastId = messages.at(-1).id;
      const conversational = messages.filter(m => (m.role === 'user' || m.role === 'assistant') && m.text?.trim());
      const tailLimit = Math.max(1, tailCount);
      const tailSlice = conversational.slice(-tailLimit);
      const tailIds = new Set(tailSlice.map(m => m.id));
      const older = messages.filter(m => !tailIds.has(m.id));

      let body = '';
      if (older.length) {
        const at = previousUptoId ? older.findIndex(m => m.id === previousUptoId) : -1;
        const fresh = at >= 0 ? older.slice(at + 1) : older;
        const summarized = fresh.length
          ? await summarize(fresh, at >= 0 ? previousSummary : '', [])
          : previousSummary;
        body = summarized.split(FILES_LINE)[0].trim();
      } else if (previousSummary) {
        body = previousSummary.trim();
      }

      const stateLines = [];
      if (cwd) stateLines.push(`Folder kerja: ${cwd}`);
      const files = changedFiles(messages);
      if (files.length) stateLines.push(`File diubah: ${files.join(', ')}`);
      const plans = openPlanItems(messages);
      if (plans.length) stateLines.push(`Rencana aktif:\n${plans.map(item => `- ${item}`).join('\n')}`);

      const tail = tailTranscript(messages, tailLimit);
      const sections = [
        body,
        stateLines.length ? `Status kerja:\n${stateLines.join('\n')}` : '',
        tail ? `${tailSlice.length} pesan terakhir:\n${tail}` : '',
      ].filter(Boolean);

      return {
        summary: sections.join('\n\n'),
        body,
        uptoMessageId: older.at(-1)?.id ?? lastId,
        lastMessageId: lastId,
        tailCount: tailSlice.length,
      };
    },
  };
}
