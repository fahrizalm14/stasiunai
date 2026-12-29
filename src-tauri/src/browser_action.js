// Runs in an isolated WKContentWorld. Only fixed status codes leave the document.
(action => {
  const { kind, selector, ref, text } = action;
  const visible = node => node instanceof Element && node.getClientRects().length > 0 && getComputedStyle(node).visibility === 'visible';
  const norm = value => String(value || '').replace(/\s+/g, ' ').trim().toLowerCase();
  const labelOf = node => {
    const parts = [
      node.getAttribute('aria-label'),
      node.labels && node.labels[0] && node.labels[0].innerText,
      node.getAttribute('placeholder'),
      node.getAttribute('title'),
      node.innerText || node.textContent,
    ];
    return parts.filter(Boolean).map(norm);
  };
  const findByText = query => {
    const needle = norm(query);
    if (!needle) return { status: 'invalid' };
    const candidates = Array.from(document.querySelectorAll('button, a, [role="button"], [role="link"], label, input, textarea, select, summary, [tabindex]')).filter(visible);
    const exact = candidates.find(node => labelOf(node).some(item => item === needle));
    if (exact) return { el: exact };
    const partial = candidates.find(node => labelOf(node).some(item => item.includes(needle)));
    if (partial) return { el: partial };
    const fallback = Array.from(document.querySelectorAll('body *')).filter(visible);
    const leaf = fallback.find(node => norm(node.innerText) === needle) || fallback.find(node => norm(node.innerText).includes(needle));
    return leaf ? { el: leaf } : { status: 'missing' };
  };
  const targetForLabel = node => {
    if (node instanceof HTMLLabelElement && node.control instanceof HTMLElement) return node.control;
    return node;
  };
  let el;
  if (ref != null) {
    const refs = window.__stasiunRefs;
    if (!(refs instanceof Map)) return 'stale';
    const found = refs.get(ref);
    if (!found || !found.isConnected) return 'stale';
    if (!visible(found)) return 'hidden';
    el = found;
  } else if (selector != null) {
    let matches;
    try { matches = document.querySelectorAll(selector); } catch { return 'invalid'; }
    if (!matches.length) return 'missing';
    el = Array.from(matches).find(visible);
    if (!el) return 'hidden';
  } else if (text != null) {
    const result = findByText(text);
    if (!result.el) return result.status;
    el = kind === 'type' || kind === 'select' ? targetForLabel(result.el) : result.el;
  }
  if (kind === 'wait') return 'ok';
  if (kind === 'scroll') {
    (el || window).scrollBy({ top: action.y, behavior: 'instant' });
    return 'ok';
  }
  if (kind === 'press') {
    const target = el || (document.activeElement instanceof HTMLElement ? document.activeElement : document.body);
    if (!(target instanceof HTMLElement)) return 'unsupported';
    if (el) target.focus();
    const key = String(action.key || '');
    if (!key) return 'invalid';
    const init = { key, bubbles: true, cancelable: true, composed: true };
    const downOk = target.dispatchEvent(new KeyboardEvent('keydown', init));
    if (downOk && key === 'Enter') {
      const form = target.closest('form');
      if (target instanceof HTMLTextAreaElement) {
        if (!target.readOnly && !target.disabled && !target.matches(':disabled')) {
          const value = String(target.value ?? '');
          const start = typeof target.selectionStart === 'number' ? target.selectionStart : value.length;
          const end = typeof target.selectionEnd === 'number' ? target.selectionEnd : start;
          if (typeof target.setRangeText === 'function') {
            target.setRangeText('\n', start, end, 'end');
          } else {
            target.value = value.slice(0, start) + '\n' + value.slice(end);
            target.selectionStart = target.selectionEnd = start + 1;
          }
          target.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, inputType: 'insertLineBreak', data: null }));
        }
      } else if (target instanceof HTMLButtonElement || target instanceof HTMLAnchorElement) {
        target.click();
      } else if (form && typeof form.requestSubmit === 'function') {
        form.requestSubmit();
      }
    } else if (downOk && key === 'Escape') {
      target.blur();
    }
    target.dispatchEvent(new KeyboardEvent('keyup', init));
    return 'ok';
  }
  if (!(el instanceof HTMLElement)) return 'unsupported';
  if (el.matches(':disabled, [aria-disabled="true"]') || el.closest('[inert]')) return 'disabled';
  if (el.matches('input[type=file]')) return 'unsupported';
  if (kind === 'hover') {
    el.scrollIntoView({ block: 'nearest' });
    const init = { bubbles: true, cancelable: true, composed: true };
    el.dispatchEvent(new PointerEvent('pointerover', init));
    el.dispatchEvent(new PointerEvent('pointerenter', { ...init, bubbles: false }));
    el.dispatchEvent(new MouseEvent('mouseover', init));
    el.dispatchEvent(new MouseEvent('mouseenter', { ...init, bubbles: false }));
    return 'ok';
  }
  if (kind === 'click') {
    el.scrollIntoView({ block: 'nearest' });
    el.click();
    return 'ok';
  }
  if (kind === 'select') {
    if (!(el instanceof HTMLSelectElement)) return 'editable';
    const wantValue = action.value != null ? String(action.value) : null;
    const wantLabel = action.label != null ? norm(action.label) : null;
    const option = Array.from(el.options).find(opt =>
      (wantValue !== null && opt.value === wantValue) || (wantLabel !== null && norm(opt.textContent) === wantLabel));
    if (!option) return 'option_missing';
    if (option.disabled) return 'disabled';
    el.focus();
    el.value = option.value;
    el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return 'ok';
  }
  if (kind !== 'type' || el.readOnly || !(el instanceof HTMLTextAreaElement ||
      (el instanceof HTMLInputElement && /^(text|search|email|url|tel|number)$/.test(el.type)))) return 'editable';
  el.focus();
  if (!el.isConnected) return 'missing';
  el.value = action.textValue;
  if (el.value !== action.textValue) return 'rejected';
  el.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, inputType: 'insertText', data: action.textValue }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  return 'ok';
})
