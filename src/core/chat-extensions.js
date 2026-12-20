// User-selected extensions stay in the application's settings database.
import { commandArgs } from './cli-manager.js';
import { normalizePath } from './artifact-paths.js';
import { canGrantTurnMcp } from './turn-mcp.js';

const libraryKey = 'cli.skills.v1';
const skillName = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export function skillLibrary(repo) {
  const all = async () => await repo.getSetting(libraryKey, []);
  return {
    base: 'Pustaka StasiunAI',
    async list() { return (await all()).map(item => item.name).sort(); },
    async read(name) { return (await all()).find(item => item.name === name)?.text ?? null; },
    async save(name, text, previous = null) {
      if (!skillName.test(name) || name.length > 64) throw new Error('Nama skill tidak valid.');
      const items = await all();
      if ((items.find(item => item.name === name)?.text ?? null) !== previous) throw new Error('Skill berubah atau sudah ada. Buka ulang.');
      const next = items.filter(item => item.name !== name);
      if (text !== null) {
        const header = text.replace(/\r\n/g, '\n').match(/^---\n([\s\S]*?)\n---(?:\n|$)/)?.[1] || '';
        if (header.match(/^name:[ \t]*(.+)$/m)?.[1].trim() !== name || !/^description:[ \t]*\S/m.test(header)
          || new TextEncoder().encode(text).length > 32768) throw new Error('Periksa name, description, dan batas 32 KiB.');
        next.push({ name, text });
      }
      await repo.setSetting(libraryKey, next);
    },
  };
}

export function validateServer({ name, target, args, enabled }) {
  if (typeof name !== 'string' || typeof target !== 'string' || !Array.isArray(args)
    || !/^[a-zA-Z0-9_][a-zA-Z0-9_-]{0,63}$/.test(name) || ['__proto__', 'constructor', 'prototype'].includes(name)) {
    throw new Error('Nama server harus berupa huruf, angka, garis bawah, atau tanda hubung.');
  }
  commandArgs({ agent: 'codex', section: 'mcp', action: 'add', name, target, args });
  if (JSON.stringify([target, args]).length > 4096) throw new Error('Konfigurasi server terlalu panjang.');
  return { name, target, args, enabled: enabled === true };
}

export function serverStore(repo, agent, cwd) {
  if (!['claude', 'codex', 'agy'].includes(agent) || !cwd?.startsWith('/')) throw new Error('Folder chat tidak tersedia.');
  const key = 'cli.mcp.v1:' + agent + ':' + normalizePath(cwd);
  const list = async () => (await repo.getSetting(key, [])).map(validateServer);
  return {
    list,
    async save(name, server, previous = null) {
      const items = await list();
      const old = items.find(item => item.name === name) ?? null;
      if (JSON.stringify(old) !== JSON.stringify(previous)) throw new Error('Daftar berubah. Muat ulang dahulu.');
      const next = items.filter(item => item.name !== name);
      if (server) {
        if (name !== server.name) throw new Error('Nama server berubah.');
        next.push(validateServer(server));
      }
      await repo.setSetting(key, next);
    },
  };
}

export async function chatExtensions(repo, agent, cwd, prompt, opts) {
  const result = { mcpServers: [], suffix: '' };
  if (!repo || opts.remote || opts.minimal || opts.sideChat) return result;
  const match = /^\/skill[ \t]+([a-z0-9-]+)(?:\s|$)/.exec(prompt.trimStart());
  if (match) {
    const text = await skillLibrary(repo).read(match[1]);
    if (!text) throw new Error('Skill tidak tersedia di pustaka StasiunAI.');
    result.suffix = '\n\nSkill yang dipilih pengguna. Tetap ikuti izin dan permintaan saat ini.\n' + text;
  }
  if (['claude', 'codex', 'agy'].includes(agent) && cwd?.startsWith('/')
    && ((agent !== 'agy' && opts.permission === 'edit') || opts.permission === 'ask')) {
    result.mcpServers = (await serverStore(repo, agent, cwd).list()).filter(item => item.enabled);
  }
  return result;
}

export function endpoint(server) {
  const url = server.target + (server.query ? '?' + new URLSearchParams(server.query).toString() : '');
  return { url, headers: server.headers ?? {} };
}

export function serverConfig(opts, agent) {
  const entries = [];
  if (!opts.minimal && !opts.sideChat && !opts.remote &&
    (opts.permission === 'edit' || (opts.permission === 'ask' && opts.onApproval)
      || (opts.mcpAccess === true && canGrantTurnMcp({ ...opts, agent })))) {
    for (const item of opts.mcpServers ?? []) {
      const { name, target, args, enabled } = validateServer(item);
      if (!enabled) continue;
      const local = target.startsWith('/');
      const { url, headers } = endpoint(item);
      const config = local ? { command: target, args } : { url };
      if (!local && Object.keys(headers).length) config[agent === 'codex' ? 'http_headers' : 'headers'] = headers;
      if (agent === 'claude') config.type = local ? 'stdio' : 'http';
      entries.push([name, config]);
    }
  }
  return Object.fromEntries(entries);
}

// Codex accepts a TOML inline table, not JSON object syntax.
export function codexServers(opts) {
  const entries = Object.entries(serverConfig(opts, 'codex')).map(([name, value]) => {
    const fields = Object.entries(value).map(([key, field]) => key + '=' + (key === 'http_headers'
      ? '{' + Object.entries(field).map(([k, v]) => JSON.stringify(k) + '=' + JSON.stringify(v)).join(',') + '}'
      : JSON.stringify(field)));
    return name + '={' + fields.join(',') + '}';
  });
  return 'mcp_servers={' + entries.join(',') + '}';
}
