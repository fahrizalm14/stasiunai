// Runs in the page before its own scripts and keeps the latest errors of this document.
// The page can read or change this list, so readers must treat it as untrusted data.
(function () {
  const MAX_ENTRIES = 60, MAX_TEXT = 2000;
  const entries = [];
  let dropped = 0;
  const cut = text => (text.length > MAX_TEXT ? text.slice(0, MAX_TEXT) + '…' : text);
  const describe = (value, depth) => {
    try {
      if (typeof value === 'string') return cut(value);
      if (value instanceof Error) {
        const head = value.name + ': ' + value.message;
        return cut(value.stack ? head + '\n' + value.stack : head);
      }
      if (typeof Element === 'function' && value instanceof Element) return '<' + value.tagName.toLowerCase() + '>';
      if (typeof value !== 'object' || value === null) return cut(String(value));
      if (depth > 1) return Array.isArray(value) ? '[…]' : '{…}';
      const keys = Object.keys(value).slice(0, 20);
      const body = keys.map(key => (Array.isArray(value) ? '' : key + ': ') + describe(value[key], depth + 1)).join(', ');
      return cut(Array.isArray(value) ? '[' + body + ']' : '{' + body + '}');
    } catch { return '(tidak terbaca)'; }
  };
  const add = (kind, message) => {
    const last = entries[entries.length - 1];
    if (last && last.kind === kind && last.message === message) { last.count += 1; return; }
    entries.push({ kind, message, count: 1 });
    if (entries.length > MAX_ENTRIES) { entries.shift(); dropped += 1; }
  };
  const format = args => {
    const rest = args.slice(0, 20);
    let text = '';
    if (typeof rest[0] === 'string') {
      text = cut(rest.shift()).replace(/%[sdifoOc%]/g, mark => {
        if (mark === '%%') return '%';
        if (!rest.length) return mark;
        const value = rest.shift();
        return mark === '%c' ? '' : describe(value, 0);
      });
    }
    return cut([text, ...rest.map(value => describe(value, 0))].filter(Boolean).join(' '));
  };
  const original = console.error;
  console.error = function (...args) {
    try { add('console', format(args)); } catch {}
    return original.apply(this, args);
  };
  window.addEventListener('error', event => {
    if (event instanceof ErrorEvent) {
      const place = event.filename ? ' (' + event.filename + ':' + event.lineno + ':' + event.colno + ')' : '';
      add('error', cut((event.error ? describe(event.error, 0) : String(event.message)) + place));
      return;
    }
    const target = event.target;
    const source = target && target !== window && (target.src || target.href);
    if (typeof source === 'string' && source) add('resource', cut('<' + target.tagName.toLowerCase() + '> ' + source));
  }, true);
  window.addEventListener('unhandledrejection', event => add('rejection', describe(event.reason, 0)));
  Object.defineProperty(window, '__stasiunConsole', { value: () => JSON.stringify({ entries, dropped }) });
})();
