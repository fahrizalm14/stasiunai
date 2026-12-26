import { expect, test } from 'bun:test';
import { codexThreadName, parseClaudeSession, parseCodexRollout } from '../../src/core/cli-sessions/parse.js';
import { readSessionForImport, scanClaudeSessions, scanCodexSessions } from '../../src/core/cli-sessions/scan.js';
import { createFakePlatform } from '../../src/platform/fake.js';
import type { Platform } from '../../src/platform/contract.js';
import { mockExecResult } from '../platform/mock.js';

const CLAUDE_ID = '1b907aa0-b3c7-4af6-bca7-086cab38a889';
const CODEX_ID = '01a26955-0bfb-7b31-85b6-ee52722395c4';

// Claude Code session JSONL: one record per line, keyed by `type`.
const CLAUDE_FILE = [
  { type: 'session-owner', sessionId: CLAUDE_ID },
  { type: 'user', cwd: '/Users/me/app', timestamp: '2026-12-16T10:00:00.000Z', message: { role: 'user', content: 'Perbaiki tombol simpan' } },
  { type: 'assistant', timestamp: '2026-12-16T10:00:05.000Z', message: { role: 'assistant', content: [{ type: 'thinking', thinking: '' }, { type: 'text', text: 'Sudah saya perbaiki.' }] } },
  { type: 'user', timestamp: '2026-12-16T10:01:00.000Z', message: { role: 'user', content: [{ type: 'tool_result', content: 'ok' }] } },
  { type: 'assistant', isSidechain: true, message: { role: 'assistant', content: [{ type: 'text', text: 'subagen' }] } },
  { type: 'ai-title', aiTitle: 'Perbaiki tombol simpan', sessionId: CLAUDE_ID },
].map(record => JSON.stringify(record)).join('\n');

// Codex rollout JSONL: session_meta carries the id and folder; injected context is not conversation.
const CODEX_FILE = [
  { timestamp: '2026-12-12T08:18:31.000Z', type: 'session_meta', payload: { id: CODEX_ID, cwd: '/Users/me/mekapro' } },
  { timestamp: '2026-12-12T08:18:32.000Z', type: 'response_item', payload: { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'sistem' }] } },
  { timestamp: '2026-12-12T08:18:33.000Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '# AGENTS.md instructions for /Users/me/mekapro\n\n...' }] } },
  { timestamp: '2026-12-12T08:18:34.000Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'jadwalkan post besok jam 7' }] } },
  { timestamp: '2026-12-12T08:18:40.000Z', type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Sudah dijadwalkan.' }] } },
].map(record => JSON.stringify(record)).join('\n');

test('Claude session parsing takes folder and title, keeps only typed text, and skips sidechains and tool results', () => {
  const session = parseClaudeSession(CLAUDE_FILE, { id: CLAUDE_ID });
  expect(session.cwd).toBe('/Users/me/app');
  expect(session.title).toBe('Perbaiki tombol simpan');
  expect(session.messages).toEqual([
    { role: 'user', text: 'Perbaiki tombol simpan' },
    { role: 'assistant', text: 'Sudah saya perbaiki.' },
  ]);
  expect(session.updatedAt).toBe(Date.parse('2026-12-16T10:01:00.000Z'));
});

test('Claude session without an ai-title falls back to the first prompt', () => {
  const text = CLAUDE_FILE.split('\n').filter(line => !line.includes('ai-title')).join('\n');
  expect(parseClaudeSession(text, { id: CLAUDE_ID }).title).toBe('Perbaiki tombol simpan');
});

test('Codex rollout parsing reads the folder from session_meta and skips injected instructions', () => {
  const session = parseCodexRollout(CODEX_FILE, { id: CODEX_ID, threadName: '' });
  expect(session.cwd).toBe('/Users/me/mekapro');
  expect(session.messages).toEqual([
    { role: 'user', text: 'jadwalkan post besok jam 7' },
    { role: 'assistant', text: 'Sudah dijadwalkan.' },
  ]);
  expect(session.title).toBe('jadwalkan post besok jam 7');
  expect(parseCodexRollout(CODEX_FILE, { id: CODEX_ID, threadName: 'Jadwal post' }).title).toBe('Jadwal post');
});

test('a tail that starts mid-line is tolerated', () => {
  const text = `ahh-potongan\n${CLAUDE_FILE}`;
  expect(parseClaudeSession(text, { id: CLAUDE_ID }).messages).toHaveLength(2);
});

test('the Codex thread name comes from the newest index entry for that session', () => {
  const index = [
    JSON.stringify({ id: CODEX_ID, thread_name: 'Nama lama' }),
    JSON.stringify({ id: 'lain', thread_name: 'Bukan ini' }),
    JSON.stringify({ id: CODEX_ID, thread_name: 'Nama baru' }),
  ].join('\n');
  expect(codexThreadName(index, CODEX_ID)).toBe('Nama baru');
  expect(codexThreadName(index, 'tidak-ada')).toBe('');
});

// A fake shell for the four read-only commands the scanner uses. It serves the in-memory files.
function withCommands(platform: Platform, mtimes: Record<string, number> = {}) {
  const read = (path: string) => platform.fs.readText(path);
  platform.proc = {
    ...platform.proc,
    run: async (cmd, args) => {
      const paths = args.filter(arg => arg.startsWith('/'));
      if (cmd === '/usr/bin/stat') {
        return mockExecResult({ code: 0, stdout: paths.map(path => `${mtimes[path] ?? 0}\n`).join('') });
      }
      if (cmd === '/usr/bin/head' || cmd === '/usr/bin/tail') {
        const lines = Number(args[args.indexOf('-n') + 1]);
        const all = (await read(paths[0])).split('\n');
        return mockExecResult({ code: 0, stdout: (cmd.endsWith('head') ? all.slice(0, lines) : all.slice(-lines)).join('\n') });
      }
      if (cmd === '/usr/bin/grep') {
        const pattern = new RegExp(args[args.indexOf('-E') + 1]);
        const count = (await read(paths[0])).split('\n').filter(line => pattern.test(line)).length;
        return mockExecResult({ code: count ? 0 : 1, stdout: `${count}\n` });
      }
      return mockExecResult({ code: 1, stdout: '' });
    },
  };
  return platform;
}

test('scanning lists Claude sessions newest first with folder, title and message count', async () => {
  const platform = withCommands(createFakePlatform({
    files: {
      [`~/.claude/projects/-Users-me-app/${CLAUDE_ID}.jsonl`]: CLAUDE_FILE,
      '~/.claude/projects/-Users-me-old/aaaaaaaa-0000-4000-8000-000000000000.jsonl': CLAUDE_FILE.replace('Perbaiki', 'Lama'),
    },
  }), {
    [`/home/stasiunai/.claude/projects/-Users-me-app/${CLAUDE_ID}.jsonl`]: 2_000,
    '/home/stasiunai/.claude/projects/-Users-me-old/aaaaaaaa-0000-4000-8000-000000000000.jsonl': 1_000,
  });
  // Only the chat's folder is listed: the sibling project folder must not leak into this list.
  const items = await scanClaudeSessions(platform, { cwd: '/Users/me/app', limit: 10 });
  expect(items.map(item => item.id)).toEqual([CLAUDE_ID]);
  expect(items[0]).toMatchObject({ agent: 'claude', cwd: '/Users/me/app', title: 'Perbaiki tombol simpan' });
  expect(items[0].messageCount).toBeGreaterThan(0);
  expect(await scanClaudeSessions(platform, { cwd: '/Users/me/app', limit: 10, exclude: new Set([CLAUDE_ID]) })).toEqual([]);
});

test('scanning lists Codex sessions from the dated folders and uses the thread name when present', async () => {
  const day = `/home/stasiunai/.codex/sessions/2026/12/12`;
  const rollout = `rollout-2026-12-12T08-18-31-${CODEX_ID}.jsonl`;
  const platform = withCommands(createFakePlatform({
    files: {
      [`~/.codex/sessions/2026/12/12/${rollout}`]: CODEX_FILE,
      '~/.codex/session_index.jsonl': `${JSON.stringify({ id: CODEX_ID, thread_name: 'Jadwal post' })}\n`,
    },
  }), { [`${day}/${rollout}`]: 5_000 });
  const items = await scanCodexSessions(platform, { cwd: '/Users/me/mekapro', limit: 5 });
  expect(items).toHaveLength(1);
  expect(items[0]).toMatchObject({ id: CODEX_ID, agent: 'codex', cwd: '/Users/me/mekapro', title: 'Jadwal post' });
  // A rollout from another folder is skipped even though it is recent.
  expect(await scanCodexSessions(platform, { cwd: '/Users/me/lain', limit: 5 })).toEqual([]);
  // Sessions already attached to a chat are not offered again.
  expect(await scanCodexSessions(platform, { cwd: '/Users/me/mekapro', exclude: new Set([CODEX_ID]) })).toEqual([]);
});

test('an empty home lists nothing and does not fail; no folder means the home folder', async () => {
  const platform = withCommands(createFakePlatform({}));
  expect(await scanClaudeSessions(platform, { cwd: '~' })).toEqual([]);
  expect(await scanCodexSessions(platform, { cwd: '~' })).toEqual([]);
});

test('import reads only the tail of the file and returns its messages with the listed folder', async () => {
  const platform = withCommands(createFakePlatform({
    files: { [`~/.claude/projects/-Users-me-app/${CLAUDE_ID}.jsonl`]: CLAUDE_FILE },
  }));
  const detail = await readSessionForImport(platform, {
    id: CLAUDE_ID, agent: 'claude', title: 'Perbaiki tombol simpan', cwd: '/Users/me/app', updatedAt: 1,
    messageCount: 2, path: `/home/stasiunai/.claude/projects/-Users-me-app/${CLAUDE_ID}.jsonl`,
  });
  expect(detail.cwd).toBe('/Users/me/app');
  expect(detail.messages.map(message => message.role)).toEqual(['user', 'assistant']);
});
