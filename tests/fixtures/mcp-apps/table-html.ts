// Self-contained test view. It follows the MCP Apps handshake without the SDK, so tests stay offline.
export const tableHtml = `<!doctype html><html lang="id"><head><meta charset="utf-8"><title>Tabel uji</title><style>
body{font:14px system-ui;margin:0;padding:12px;color:light-dark(#222,#eee)}table{border-collapse:collapse;width:100%}
th,td{border-bottom:1px solid #8886;padding:6px;text-align:left}input{font:inherit;padding:4px 8px}</style></head><body>
<label>Saring <input id="filter" autocomplete="off"></label> <button id="full">Layar penuh</button>
<p id="state">Menunggu data</p><table><thead><tr><th>ID</th><th>Nama</th><th>Kota</th></tr></thead><tbody id="rows"></tbody></table>
<script>(() => {
  let id = 0, args = {}, waiting = new Map();
  const $ = name => document.getElementById(name);
  const post = message => parent.postMessage({ jsonrpc: '2.0', ...message }, '*');
  const request = (method, params) => new Promise((resolve, reject) => { waiting.set(++id, { resolve, reject }); post({ id, method, params }); });
  const show = result => {
    const data = result.structuredContent || { rows: [] };
    $('rows').replaceChildren(...data.rows.map(row => { const tr = document.createElement('tr');
      for (const value of [row.id, row.name, row.city]) { const td = document.createElement('td'); td.textContent = value; tr.append(td); }
      return tr; }));
    $('state').textContent = data.rows.length + ' baris, panggilan ke-' + data.count;
    post({ method: 'ui/notifications/size-changed', params: { height: document.documentElement.scrollHeight } });
  };
  addEventListener('message', event => {
    if (event.source !== parent) return;
    const message = event.data || {};
    if (message.id !== undefined && !message.method) { const item = waiting.get(message.id); waiting.delete(message.id);
      if (item) message.error ? item.reject(new Error(message.error.message)) : item.resolve(message.result); return; }
    if (message.method === 'ui/notifications/tool-input') { args = message.params.arguments || {}; $('filter').value = args.filter || ''; }
    if (message.method === 'ui/notifications/tool-result') show(message.params);
    if (message.method === 'ui/notifications/host-context-changed' && message.params.displayMode) document.body.dataset.mode = message.params.displayMode;
    if (message.method === 'ui/resource-teardown') post({ id: message.id, result: {} });
  });
  $('filter').addEventListener('change', () => request('tools/call', { name: 'filter_rows', arguments: { ...args, filter: $('filter').value } })
    .then(show, error => { $('state').textContent = 'Ditolak: ' + error.message; }));
  $('full').addEventListener('click', () => request('ui/request-display-mode', { mode: 'fullscreen' }).then(result => { document.body.dataset.mode = result.mode; }));
  request('ui/initialize', { protocolVersion: '2026-01-26', appInfo: { name: 'tabel-uji', version: '1.0.0' },
    appCapabilities: { availableDisplayModes: ['inline', 'fullscreen'] } }).then(() => post({ method: 'ui/notifications/initialized' }));
})();</script></body></html>`;
