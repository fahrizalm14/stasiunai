// Evaluated in an isolated world, so page scripts cannot change these built-ins.
(() => {
  const MAX_TEXT = 200000, MAX_CONTROLS = 120, MAX_LINKS = 80;
  const SECRET = /passw|pwd|sandi|passcode|secret|token|otp|cvc|cvv|one-time-code|cc-/i;
  const clean = (text, max) => String(text || '').replace(/\s+/g, ' ').trim().slice(0, max);
  const secret = el => el.type === 'password'
    || SECRET.test([el.getAttribute('autocomplete'), el.name, el.id].filter(Boolean).join(' '));
  const shown = el => el.getClientRects().length > 0;
  const roots = [document];
  let visited = 0;
  // Error overlays of Vite and Next.js live in open shadow roots, which innerText skips.
  for (let i = 0; i < roots.length && roots.length < 40; i += 1) {
    for (const el of roots[i].querySelectorAll('*')) {
      if (el.shadowRoot && roots.length < 40) roots.push(el.shadowRoot);
      if ((visited += 1) > 20000) break;
    }
  }
  const all = selector => roots.flatMap(root => [...root.querySelectorAll(selector)]);
  const parts = [document.body ? document.body.innerText : ''];
  for (const root of roots.slice(1)) {
    for (const child of root.children) if (!/^(style|script|link)$/i.test(child.tagName)) parts.push(child.innerText || '');
  }
  const text = parts.filter(Boolean).join('\n\n');
  const label = el => clean(el.getAttribute('aria-label') || (el.labels && el.labels[0] && el.labels[0].innerText)
    || el.placeholder || el.title || (/^(button|a)$/i.test(el.tagName) ? el.innerText : '') || el.name || el.id, 120);
  const selector = el => {
    if (el.getRootNode() !== document) return '';
    const parts = [];
    for (let node = el; node && parts.length < 20; node = node.parentElement) {
      if (node.id && document.querySelector('#' + CSS.escape(node.id)) === node) {
        parts.unshift('#' + CSS.escape(node.id));
        break;
      }
      const index = node.parentElement ? Array.prototype.indexOf.call(node.parentElement.children, node) + 1 : 1;
      parts.unshift(CSS.escape(node.localName) + ':nth-child(' + index + ')');
    }
    const path = parts.join('>');
    return path.length <= 500 && document.querySelector(path) === el ? path : '';
  };
  const fields = all('input, textarea, select');
  const refs = new Map();
  let nextRef = 0;
  const assignRef = el => {
    nextRef += 1;
    refs.set(nextRef, el);
    return nextRef;
  };
  const controls = [...all('button, [role="button"]'), ...fields].filter(shown).slice(0, MAX_CONTROLS).map(el => {
    const tag = el.tagName.toLowerCase();
    const type = tag === 'input' ? el.type : tag;
    const item = { ref: assignRef(el), type, selector: selector(el), label: label(el), disabled: Boolean(el.disabled) };
    if (type === 'checkbox' || type === 'radio') item.checked = el.checked;
    else if (/^(input|textarea|select)$/.test(tag) && el.value) item.value = secret(el) ? '(disembunyikan)' : clean(el.value, 300);
    return item;
  });
  const links = all('a[href]').filter(shown).slice(0, MAX_LINKS).map(el => ({
    ref: assignRef(el), text: label(el), selector: selector(el), url: el.href.slice(0, 500),
  }));
  window.__stasiunRefs = refs;
  return JSON.stringify({
    text: text.slice(0, MAX_TEXT),
    cut: text.length > MAX_TEXT,
    controls,
    links,
    // A password field switched to plain text would be readable in a screenshot.
    exposedSecret: fields.some(el => shown(el) && el.value && /^(text|search|tel|number|textarea)$/.test(el.type) && secret(el)),
  });
})()
