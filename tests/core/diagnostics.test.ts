import { expect, test } from 'bun:test';
import { chmod, mkdir, writeFile } from 'node:fs/promises';
import { collectDiagnostics } from '../../src/core/diagnostics/collect.js';
import { formatReport, formatSummary } from '../../src/core/diagnostics/report.js';
import { createLogger, errorFields } from '../../src/core/log/logger.js';
import { readRecentProblems } from '../../src/core/log/read.js';
import type { Platform } from '../../src/platform/contract.js';
import { createNodePlatform } from '../../src/platform/node.js';
import { inTemp } from '../temp.js';

const TOKEN = 'sk-ant-api03-abcdefghijklmnop1234567890';
const PROMPT = 'Tolong rahasiakan rencana peluncuran produk kami';
const CONTENT = 'baris rahasia dari berkas gaji karyawan';
const CHAT = '3f2b8c1a-9d4e-4a77-8c21-5e0f6b9a1d33';
const TURN = 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d';

/** A temp home with no CLI installed anywhere, whatever this machine has. */
const platformAt = (home: string): Platform => {
  const node = createNodePlatform();
  return {
    ...node,
    fs: {
      ...node.fs,
      home: async () => home,
      exists: async path => !/^\/(opt\/homebrew|usr\/local)\//.test(path) && node.fs.exists(path),
    },
    proc: {
      ...node.proc,
      run: async (command, args, options) => command === '/usr/bin/env'
        ? { code: 0, signal: null, stdout: 'PATH=', stderr: '', truncated: false }
        : node.proc.run(command, args, options),
    },
  };
};

test('the page still collects when no CLI is installed and the database will not open', () => inTemp(async home => {
  await mkdir(`${home}/.stasiunai`, { recursive: true });
  await writeFile(`${home}/.stasiunai/stasiunai.db`, `${CONTENT}\n`.repeat(200));
  const data = await collectDiagnostics(platformAt(home));
  expect(data.clis.map(cli => cli.status)).toEqual(['missing', 'missing', 'missing']);
  expect(data.database.status).toBe('damaged');
  expect(data.storage?.find(item => item.kind === 'database')?.bytes).toBeGreaterThan(0);
  expect(formatReport(data)).not.toContain('gaji');
}));

test('a CLI that fails to run is reported as broken', () => inTemp(async home => {
  await mkdir(`${home}/.local/bin`, { recursive: true });
  await writeFile(`${home}/.local/bin/claude`, '#!/bin/sh\nexit 1\n');
  await chmod(`${home}/.local/bin/claude`, 0o755);
  const data = await collectDiagnostics(platformAt(home));
  expect(data.clis[0]).toMatchObject({ status: 'broken', path: '~/.local/bin/claude' });
  expect(data.database.status).toBe('absent');
}));

test('the report and summary carry no credentials, content or full home path', () => inTemp(async home => {
  const platform = platformAt(home);
  const log = createLogger();
  await log.attach(platform);
  const error = new Error(`Gagal membaca ${home}/proyek/a.ts ${TOKEN}: ${PROMPT}\n${CONTENT}`);
  log.error('turn', 'turn-failed', { chatId: CHAT, turnId: TURN, ...errorFields(error, [PROMPT]) });
  await log.flush();
  // A line the logger did not write must be cleaned on the way out too.
  await writeFile(`${home}/.stasiunai/logs/host.jsonl`, `${JSON.stringify({
    time: '2026-01-02T03:04:05.000Z', level: 'error', area: 'app', event: 'outside',
    message: `${TOKEN} di /Users/budi/x dan ${home}/y`,
  })}\nbukan json\n`);

  const data = await collectDiagnostics(platform);
  for (const text of [formatReport(data), formatSummary(data)]) {
    for (const secret of [TOKEN, 'rahasiakan', 'gaji', home, 'budi']) expect(text).not.toContain(secret);
    expect(text).toContain('turn-failed');
    expect(text).toContain('outside');
  }
  expect(formatReport(data)).toContain(`chat ${CHAT}, giliran ${TURN}`);
}));

test('recent problems come from every stream, newest first', () => inTemp(async home => {
  const folder = `${home}/.stasiunai/logs`;
  await mkdir(folder, { recursive: true });
  const line = (minute: number, level: string, event: string) =>
    JSON.stringify({ time: `2026-01-02T03:0${minute}:00.000Z`, level, area: 'app', event });
  await writeFile(`${folder}/app.jsonl`, `${line(1, 'warn', 'lama')}\n${line(5, 'info', 'biasa')}\n{"terpotong`);
  await writeFile(`${folder}/host.jsonl`, `${line(3, 'error', 'host')}\n`);
  await writeFile(`${folder}/native.jsonl`, `${line(4, 'error', 'panic')}\n`);
  const found = await readRecentProblems(platformAt(home), 2);
  expect(found.map(entry => entry.event)).toEqual(['panic', 'host']);
}));
