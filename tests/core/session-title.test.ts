import { expect, test } from 'bun:test';
import { claudeProjectDir, parseClaudeAiTitle, parseCodexThreadName, readCliSessionTitle } from '../../src/core/session-title.js';
import { createFakePlatform } from '../../src/platform/fake.js';

const SID = '846d0b84-309b-4c62-905c-219e490815aa';

test('Claude project folder mirrors Claude Code encoding of the working directory', () => {
  expect(claudeProjectDir('/Users/emhafahrizal/Developer/stasiunai')).toBe('-Users-emhafahrizal-Developer-stasiunai');
  expect(claudeProjectDir('/Users/me/my_app.v2')).toBe('-Users-me-my-app-v2');
});

test('Claude parser keeps the newest ai-title and skips malformed lines', () => {
  const text = [
    '{"type":"user","message":"hai"}',
    '{"type":"ai-title","aiTitle":"Judul awal","sessionId":"x"}',
    '{"type":"ai-title","aiTitle":"Persiapan open source repo"',
    '{"type":"ai-title","aiTitle":"  Persiapan   open source  repo ","sessionId":"x"}',
  ].join('\n');
  expect(parseClaudeAiTitle(text)).toBe('Persiapan open source repo');
  expect(parseClaudeAiTitle('{"type":"user"}\n')).toBeNull();
});

test('Codex parser picks the latest thread_name for the requested session only', () => {
  const text = [
    JSON.stringify({ id: SID, thread_name: 'menurut kamu ini pas gak' }),
    JSON.stringify({ id: 'other', thread_name: 'Sesi lain' }),
    JSON.stringify({ id: SID, thread_name: 'Evaluasi copy promo soft opening' }),
  ].join('\n');
  expect(parseCodexThreadName(text, SID)).toBe('Evaluasi copy promo soft opening');
  expect(parseCodexThreadName(text, 'missing')).toBeNull();
});

test('readCliSessionTitle reads Claude titles from the session file of the working directory', async () => {
  const cwd = '/Users/me/my-app';
  const platform = createFakePlatform({
    files: {
      [`~/.claude/projects/-Users-me-my-app/${SID}.jsonl`]:
        '{"type":"ai-title","aiTitle":"Perbaiki login"}\n',
    },
  });
  expect(await readCliSessionTitle(platform, { agent: 'claude', sessionId: SID, cwd })).toBe('Perbaiki login');
  expect(await readCliSessionTitle(platform, { agent: 'claude', sessionId: 'tidak-ada', cwd })).toBeNull();
});

test('readCliSessionTitle reads Codex names from the session index and tolerates a missing index', async () => {
  const platform = createFakePlatform({
    files: { '~/.codex/session_index.jsonl': `${JSON.stringify({ id: SID, thread_name: 'Ringkas kode' })}\n` },
  });
  expect(await readCliSessionTitle(platform, { agent: 'codex', sessionId: SID })).toBe('Ringkas kode');
  const empty = createFakePlatform({});
  expect(await readCliSessionTitle(empty, { agent: 'codex', sessionId: SID })).toBeNull();
});

// Fake sqlite3: records the call and answers with the given rows (JSON) or an exit code.
function sqlitePlatform({ rows = [], code = 0 }: { rows?: Array<Record<string, unknown>>; code?: number } = {}) {
  const calls: Array<{ cmd: string; args: string[]; input?: string }> = [];
  const base = createFakePlatform({});
  const platform = {
    ...base,
    proc: {
      ...base.proc,
      run: async (cmd: string, args: string[], opts?: { input?: string }) => {
        calls.push({ cmd, args, input: opts?.input });
        return { code, stdout: JSON.stringify(rows), stderr: '', signal: null, truncated: false };
      },
    },
  };
  return { platform, calls };
}

test('Antigravity title comes from conversation_summaries, read-only, with the id bound as a parameter', async () => {
  const { platform, calls } = sqlitePlatform({ rows: [{ title: 'Ringkas kode agy', preview: 'x' }] });
  expect(await readCliSessionTitle(platform, { agent: 'agy', sessionId: SID })).toBe('Ringkas kode agy');
  const [call] = calls;
  expect(call.cmd).toBe('/usr/bin/sqlite3');
  expect(call.args).toContain('-readonly');
  expect(call.args.at(-1)).toBe('/home/stasiunai/.gemini/antigravity-cli/conversation_summaries.db');
  expect(call.input).toContain('.parameter set :conversationId "CAST(X');
  expect(call.input).not.toContain(SID);
});

test('Antigravity falls back to the preview when the title is empty, and to null when there is no row', async () => {
  const withPreview = sqlitePlatform({ rows: [{ title: '', preview: 'Pratinjau pesan' }] });
  expect(await readCliSessionTitle(withPreview.platform, { agent: 'agy', sessionId: SID })).toBe('Pratinjau pesan');
  const empty = sqlitePlatform({ rows: [] });
  expect(await readCliSessionTitle(empty.platform, { agent: 'agy', sessionId: SID })).toBeNull();
  const failed = sqlitePlatform({ code: 1 });
  expect(await readCliSessionTitle(failed.platform, { agent: 'agy', sessionId: SID })).toBeNull();
});

test('readCliSessionTitle returns null for agents without a known title store', async () => {
  const platform = createFakePlatform({});
  expect(await readCliSessionTitle(platform, { agent: 'unknown', sessionId: SID })).toBeNull();
});
