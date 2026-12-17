// Composer Markdown shortcuts without visible chrome: "- " becomes a • bullet, Enter continues a list,
// ⌘/Ctrl+B bold, ⌘/Ctrl+E code.

import { autoBullet, continueList, toggleWrap } from './composer-format.js';

/**
 * Replace the textarea text while keeping native undo where the browser supports it.
 * @param {HTMLTextAreaElement} textarea @param {import('./composer-format.js').TextEdit} edit
 */
function applyEdit(textarea, edit) {
  textarea.setSelectionRange(0, textarea.value.length);
  let applied = false;
  try {
    applied = typeof document.execCommand === 'function' && document.execCommand('insertText', false, edit.value);
  } catch {
    applied = false;
  }
  if (!applied || textarea.value !== edit.value) {
    textarea.value = edit.value;
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
  }
  textarea.setSelectionRange(edit.start, edit.end);
}

/**
 * Handle a composer keydown. Returns whether the event was consumed.
 * @param {HTMLTextAreaElement} textarea @param {KeyboardEvent} event
 * @returns {boolean}
 */
export function handleComposerShortcut(textarea, event) {
  if (event.isComposing) return false;
  if (event.key === ' ' && !event.metaKey && !event.ctrlKey && !event.altKey) {
    const edit = autoBullet(textarea.value, textarea.selectionStart, textarea.selectionEnd);
    if (!edit) return false;
    event.preventDefault();
    applyEdit(textarea, edit);
    return true;
  }
  // Plain Enter is left to the composer and always sends. ⌘/Ctrl+Enter or Shift+Enter makes a new line;
  // on a list line it adds the next item, and on an empty item it ends the list.
  const newLine = event.key === 'Enter' && !event.altKey && (event.metaKey || event.ctrlKey || event.shiftKey);
  if (newLine) {
    const { value, selectionStart: start, selectionEnd: end } = textarea;
    const listEdit = continueList(value, start, end);
    if (!listEdit && !event.metaKey && !event.ctrlKey) return false; // native Shift+Enter newline
    event.preventDefault();
    applyEdit(textarea, listEdit ?? { value: `${value.slice(0, start)}\n${value.slice(end)}`, start: start + 1, end: start + 1 });
    return true;
  }
  if (!(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey) return false;
  const key = event.key.toLowerCase();
  if (key !== 'b' && key !== 'e') return false;
  event.preventDefault();
  applyEdit(textarea, toggleWrap(textarea.value, textarea.selectionStart, textarea.selectionEnd, key === 'b' ? '**' : '`'));
  return true;
}
