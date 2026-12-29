// Runs in the page before its own scripts and records failed network requests of this document.
// The page can read or change this list, so readers must treat it as untrusted data.
(function () {
  const MAX_ENTRIES = 60, MAX_TEXT = 1000;
  const entries = [];
  let dropped = 0;
  const cut = text => {
    const str = String(text || '');
    return str.length > MAX_TEXT ? str.slice(0, MAX_TEXT) + '…' : str;
  };
  const add = (kind, method, url, status, message) => {
    const item = {
      kind: cut(kind),
      method: cut(method || 'GET').toUpperCase(),
      url: cut(url),
      status: Number.isFinite(status) ? status : 0,
      message: cut(message),
    };
    const last = entries[entries.length - 1];
    if (last && last.kind === item.kind && last.method === item.method && last.url === item.url && last.status === item.status && last.message === item.message) {
      last.count += 1;
      return;
    }
    entries.push({ ...item, count: 1 });
    if (entries.length > MAX_ENTRIES) { entries.shift(); dropped += 1; }
  };
  const urlOf = input => {
    try {
      if (typeof input === 'string') return input;
      if (input && typeof input.url === 'string') return input.url;
      return String(input || '');
    } catch { return ''; }
  };
  const methodOf = (input, init) => {
    try {
      if (init && typeof init.method === 'string') return init.method;
      if (input && typeof input.method === 'string') return input.method;
    } catch {}
    return 'GET';
  };
  if (typeof window.fetch === 'function') {
    const origFetch = window.fetch;
    window.fetch = function (input, init) {
      const method = methodOf(input, init);
      const url = urlOf(input);
      return origFetch.apply(this, arguments).then(res => {
        if (res && !res.ok) add('fetch', method, res.url || url, res.status, res.statusText || 'HTTP error');
        return res;
      }, err => {
        add('fetch', method, url, 0, err && err.message ? err.message : String(err));
        throw err;
      });
    };
  }
  if (typeof XMLHttpRequest === 'function') {
    const origOpen = XMLHttpRequest.prototype.open;
    const origSend = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.open = function (method, url) {
      this.__stasiunMeta = { method: String(method || 'GET'), url: String(url || '') };
      return origOpen.apply(this, arguments);
    };
    XMLHttpRequest.prototype.send = function () {
      const meta = this.__stasiunMeta || { method: 'GET', url: '' };
      this.addEventListener('loadend', () => {
        if (this.status === 0 || this.status >= 400) {
          add('xhr', meta.method, this.responseURL || meta.url, this.status, this.statusText || (this.status === 0 ? 'Network error' : 'HTTP error'));
        }
      }, { once: true });
      return origSend.apply(this, arguments);
    };
  }
  window.addEventListener('error', event => {
    const target = event.target;
    const source = target && target !== window && (target.src || target.href);
    if (typeof source === 'string' && source) add('resource', 'GET', source, 0, '<' + target.tagName.toLowerCase() + '> load failed');
  }, true);
  Object.defineProperty(window, '__stasiunNetwork', { value: () => JSON.stringify({ entries, dropped }) });
})();
