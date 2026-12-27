// Runs in an isolated WKContentWorld. Only fixed status codes leave the document.
(action => {
  const { kind, selector } = action;
  let el;
  if (selector != null) {
    try { el = document.querySelector(selector); } catch { return 'invalid'; }
    if (!el) return 'missing';
    if (!el.getClientRects().length || getComputedStyle(el).visibility !== 'visible') return 'hidden';
  }
  if (kind === 'wait') return 'ok';
  if (kind === 'scroll') {
    (el || window).scrollBy({ top: action.y, behavior: 'instant' });
    return 'ok';
  }
  if (!(el instanceof HTMLElement)) return 'unsupported';
  if (el.matches(':disabled, [aria-disabled="true"]') || el.closest('[inert]')) return 'disabled';
  if (el.matches('input[type=file]')) return 'unsupported';
  if (kind === 'click') {
    el.scrollIntoView({ block: 'nearest' });
    el.click();
    return 'ok';
  }
  if (kind !== 'type' || el.readOnly || !(el instanceof HTMLTextAreaElement ||
      (el instanceof HTMLInputElement && /^(text|search|email|url|tel|number)$/.test(el.type)))) return 'editable';
  el.focus();
  if (!el.isConnected) return 'missing';
  el.value = action.text;
  if (el.value !== action.text) return 'rejected';
  el.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, inputType: 'insertText', data: action.text }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  return 'ok';
})
