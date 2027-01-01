// Small form building blocks shared by dialogs: helper text and a labelled control.

/** Muted helper text shown under or between controls. */
export function createFormHint(text = ''): HTMLParagraphElement {
  const el = document.createElement('p');
  el.className = 'form-hint';
  el.textContent = text;
  return el;
}

/** Label plus control, with an optional hint linked by `${id}-hint`. */
export function createFormField(id: string, labelText: string, control: HTMLElement, hintText = ''): HTMLDivElement {
  const field = document.createElement('div');
  field.className = 'form-field';
  const label = document.createElement('label');
  label.className = 'form-label';
  label.htmlFor = id;
  label.textContent = labelText;
  field.append(label, control);
  if (hintText) {
    const hint = createFormHint(hintText);
    hint.id = `${id}-hint`;
    field.append(hint);
  }
  return field;
}
