// Native configuration commands only. Never forward arbitrary subcommands or raw configuration.
const actions = {
  claude: { mcp: ['list', 'get', 'add', 'remove'], plugin: ['list', 'available', 'details', 'install', 'update', 'enable', 'disable', 'uninstall'] },
  codex: { mcp: ['list', 'add', 'remove'], plugin: ['list', 'available', 'install', 'uninstall'] },
  agy: { mcp: ['list', 'add', 'enable', 'disable', 'remove'], plugin: ['list', 'install', 'enable', 'disable', 'uninstall'] },
};

export function cliActions(agent, section) {
  if (section === 'marketplace' && ['claude', 'codex'].includes(agent)) return ['list', 'add', 'update', 'remove'];
  return Object.hasOwn(actions, agent) && ['mcp', 'plugin'].includes(section) ? actions[agent][section] : [];
}

const identifier = /^[a-zA-Z0-9_][a-zA-Z0-9._-]{0,127}$/;
export function commandArgs({ agent, section, action, name = '', target = '', args = [], project = false }) {
  if (!cliActions(agent, section).includes(action)) throw new Error('Operasi tidak didukung.');
  if (section === 'marketplace') {
    const prefix = ['plugin', 'marketplace'];
    if (action === 'list') return [...prefix, 'list', '--json'];
    if (action === 'add') {
      if (!/^[A-Za-z0-9_][A-Za-z0-9_.-]*\/[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(name)) {
        throw new Error('Isi sumber GitHub dengan format pemilik/repositori.');
      }
    } else if (!identifier.test(name)) throw new Error('Isi nama marketplace.');
    return [...prefix, agent === 'codex' && action === 'update' ? 'upgrade' : action, name];
  }
  if (action === 'list' || action === 'available') {
    if (section === 'mcp') return ['mcp', 'list', ...(agent === 'codex' ? ['--json'] : [])];
    return ['plugin', 'list', '--json', ...(action === 'available' ? ['--available'] : [])];
  }
  const parts = name.split('@');
  if (parts.length > (section === 'plugin' ? 2 : 1) || !parts.every(s => identifier.test(s))) {
    throw new Error('Gunakan nama yang valid tanpa spasi atau opsi CLI.');
  }
  if (section === 'plugin') {
    const verb = agent === 'codex' ? ({ install: 'add', uninstall: 'remove' }[action] || action) : action;
    return ['plugin', verb, name];
  }
  if (action === 'get') return ['mcp', 'get', name];
  if (project && agent !== 'claude') throw new Error('Cakupan proyek tidak didukung.');
  const scope = agent === 'claude' ? ['--scope', project ? 'project' : 'user'] : [];
  const prefix = ['mcp', action, ...scope];
  if (action !== 'add') return [...prefix, name];
  if (!Array.isArray(args)) throw new Error('Argumen harus berupa daftar JSON.');
  if (target.startsWith('/') && !/[\0\r\n]/.test(target)) {
    if (!args.every(arg => typeof arg === 'string' && !arg.includes('\0'))) {
      throw new Error('Argumen harus berupa daftar teks JSON.');
    }
    return [...prefix, name, '--', target, ...args];
  }
  const url = URL.canParse(target) && new URL(target);
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash || args.length) {
    throw new Error('Gunakan URL HTTP tanpa kredensial, kueri, atau argumen, atau path absolut program.');
  }
  if (agent === 'claude') return [...prefix, '--transport', 'http', name, target];
  if (agent === 'codex') return [...prefix, name, '--url', target];
  return [...prefix, '--type', 'http', name, target];
}

// Only project public inventory fields. Server arguments, headers and environment can contain secrets.
function inventory(data, rows = [], source = '') {
  if (Array.isArray(data)) {
    for (const item of data) inventory(item, rows, source);
  } else if (data && typeof data === 'object') {
    const label = data.id || data.name || data.pluginName;
    const market = data.marketplaceName || data.marketplace?.name || source;
    if (typeof label === 'string' && !data.plugins) {
      const id = market && !label.includes('@') ? label + '@' + market : label;
      rows.push([id, data.version, data.scope, typeof data.enabled === 'boolean' ? (data.enabled ? 'aktif' : 'nonaktif') : '',
        typeof data.installed === 'boolean' ? (data.installed ? 'terpasang' : 'tersedia') : ''].filter(v => typeof v === 'string' && v).join(' · '));
    }
    for (const key of ['plugins', 'installed', 'available', 'marketplaces', 'data', 'items']) {
      if (data[key]) inventory(data[key], rows, data.plugins ? label : market);
    }
  }
  return rows;
}

export function summarizeInventory(output, json) {
  if (json) {
    let data;
    try { data = JSON.parse(output); } catch { throw new Error('Respons JSON CLI tidak valid.'); }
    const rows = inventory(data);
    return rows.join('\n') || 'Tidak ada entri yang dikenali.';
  }
  return output.replace(/\x1b\[[0-9;]*m/g, '').split('\n').flatMap(line => {
    const match = line.match(/^\s*(?:[-•✓✗]\s*)?([\w.-]+)\s*:/);
    if (!match || /^(https?|args|env|headers?|token|command|url|authorization)$/i.test(match[1])) return [];
    const status = line.match(/\b(not connected|not checked|connected|disabled|enabled|failed to connect|pending approval|needs authentication)\b/i);
    return [[match[1], status?.[0]].filter(Boolean).join(' · ')];
  }).join('\n') || 'Tidak ada server yang dikenali.';
}

/** @param {import('../platform/contract.js').Platform} platform */
export async function runManagement(platform, request, root = '') {
  const args = commandArgs(request);
  const home = await platform.fs.home();
  if (request.project && !root) throw new Error('Pilih proyek dahulu.');
  const codex = request.agent === 'codex';
  const command = codex ? home + '/.bun/bin/bun' : home + '/.local/bin/' + request.agent;
  if (codex) args.unshift(home + '/.bun/install/global/node_modules/@openai/codex/bin/codex.js');
  const result = await platform.proc.run(command, args, { cwd: request.project ? root : home, timeout: 60000 });
  if (result.code !== 0) throw new Error('Perintah gagal. Periksa versi CLI, nama, cakupan, dan koneksi.');
  if (result.truncated) throw new Error('Keluaran CLI terlalu panjang. Periksa ulang daftar.');
  if (request.action === 'get') {
    const status = result.stdout.match(/^\s*Status:\s*.*?\b(not connected|not checked|connected|disabled|failed to connect|pending approval|needs authentication)\b/im);
    return request.name + ' · ' + (status?.[1] || 'Status tidak tersedia');
  }
  if (request.action === 'details') return result.stdout.trim();
  if (['list', 'available'].includes(request.action)) return summarizeInventory(result.stdout, args.includes('--json'));
  return 'Perintah berhasil. Muat ulang daftar untuk memeriksa hasilnya.';
}
