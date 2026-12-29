// Runs in an isolated WKContentWorld so page scripts cannot tamper with selection state.
(() => {
  if (typeof window.__stasiunPickCancel === 'function') window.__stasiunPickCancel();
  window.__stasiunPickResult = '';
  const clean = (text, max) => String(text || '').replace(/\s+/g, ' ').trim().slice(0, max);
  const labelOf = el => clean(el.getAttribute('aria-label') || (el.labels && el.labels[0] && el.labels[0].innerText)
    || el.getAttribute('placeholder') || el.getAttribute('title') || el.innerText || el.name || el.id, 160);
  const selectorOf = el => {
    const parts = [];
    for (let node = el; node && parts.length < 16; node = node.parentElement) {
      if (node.id && document.querySelector('#' + CSS.escape(node.id)) === node) {
        parts.unshift('#' + CSS.escape(node.id));
        break;
      }
      const index = node.parentElement ? Array.prototype.indexOf.call(node.parentElement.children, node) + 1 : 1;
      parts.unshift(CSS.escape(node.localName) + ':nth-child(' + index + ')');
    }
    const path = parts.join('>');
    return path.length <= 400 ? path : '';
  };
  const box = document.createElement('div');
  box.setAttribute('aria-hidden', 'true');
  box.style.cssText = 'position:fixed;pointer-events:none;z-index:2147483647;border:2px solid #2563eb;background:rgba(37,99,235,0.12);border-radius:3px;top:0;left:0;width:0;height:0;display:none;box-sizing:border-box;';
  document.documentElement.appendChild(box);

  let active = true;
  const finish = payload => {
    if (!active) return;
    active = false;
    window.__stasiunPickResult = JSON.stringify(payload);
    window.__stasiunPickCancel = null;
    document.removeEventListener('mousemove', onMove, true);
    document.removeEventListener('click', onClick, true);
    document.removeEventListener('keydown', onKey, true);
    box.remove();
  };
  const onMove = event => {
    const target = event.target instanceof Element ? event.target : null;
    if (!target || target === box) return;
    const rect = target.getBoundingClientRect();
    box.style.display = 'block';
    box.style.top = rect.top + 'px';
    box.style.left = rect.left + 'px';
    box.style.width = rect.width + 'px';
    box.style.height = rect.height + 'px';
  };
  const onClick = event => {
    const target = event.target instanceof Element ? event.target : null;
    if (!target || target === box) return;
    event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation();
    finish({
      cancelled: false,
      url: String(location.href || '').slice(0, 500),
      title: clean(document.title, 120),
      tag: target.tagName.toLowerCase(),
      label: labelOf(target),
      text: clean(target.innerText || target.textContent, 240),
      selector: selectorOf(target),
    });
  };
  const onKey = event => {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    event.stopPropagation();
    finish({ cancelled: true });
  };
  document.addEventListener('mousemove', onMove, true);
  document.addEventListener('click', onClick, true);
  document.addEventListener('keydown', onKey, true);
  window.__stasiunPickCancel = () => finish({ cancelled: true });
  return 'ok';
})()
