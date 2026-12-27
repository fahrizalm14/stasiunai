// Form for running one tool directly: its input fields, a note about what will run, and the run button.
import { t } from '../../core/i18n/index.js';
import type { InputField } from '../../core/mcp/tool-input.js';
import { createUiButton, createUiInput, createUiSelect } from '../primitives.js';

export interface InputFormOptions {
  title: string;
  note: string;
  onBack: () => void;
  onRun: (answers: Record<string, string>) => Promise<void>;
}

let forms = 0;

export function createInputForm(fields: InputField[], options: InputFormOptions) {
  const prefix = `mcp-input-${++forms}`;
  const el = document.createElement('form');
  el.className = 'panel-apps-form';
  const title = document.createElement('h3');
  title.textContent = options.title;
  const note = document.createElement('p');
  note.className = 'panel-apps-note';
  note.textContent = options.note;
  const answers: Record<string, string> = Object.create(null) as Record<string, string>;
  const controls: { focus: () => void }[] = [];
  const nodes = fields.map((field, index) => {
    answers[field.name] = field.initial;
    const row = document.createElement('div');
    row.className = 'panel-apps-field';
    const label = document.createElement('label');
    const id = `${prefix}-${index}`;
    label.htmlFor = id;
    label.textContent = field.required ? `${field.label} (${t('apps.required')})` : field.label;
    const control = field.type === 'choice' || field.type === 'boolean' ? select(field, id) : input(field, id);
    controls.push(control);
    row.append(label, control.el);
    if (field.description) {
      const hint = document.createElement('p');
      hint.className = 'panel-apps-note';
      hint.textContent = field.description;
      row.append(hint);
    }
    return row;
  });

  function input(field: InputField, id: string) {
    const control = createUiInput({
      id, value: field.initial, mono: field.type === 'json', placeholder: field.type === 'json' ? 'JSON' : '',
      onInput: value => { answers[field.name] = value; },
    });
    return { el: control.el, focus: () => control.input.focus() };
  }
  function select(field: InputField, id: string) {
    const choices = field.type === 'boolean'
      ? [{ value: 'true', label: t('apps.yes') }, { value: 'false', label: t('apps.no') }]
      : field.choices.map(value => ({ value, label: value }));
    const control = createUiSelect({
      id, value: field.initial, ariaLabel: field.label, options: [{ value: '', label: t('apps.unset') }, ...choices],
      onChange: value => { answers[field.name] = value; },
    });
    return { el: control.el, focus: () => control.trigger.focus() };
  }

  const error = document.createElement('p');
  error.className = 'mcp-app-error';
  error.setAttribute('role', 'alert');
  error.hidden = true;
  const run = createUiButton({ label: t('apps.run'), variant: 'primary', size: 'sm', type: 'submit' });
  const back = createUiButton({ label: t('apps.back'), variant: 'secondary', size: 'sm', onClick: options.onBack });
  const actions = document.createElement('div');
  actions.className = 'mcp-app-actions';
  actions.append(run, back);
  el.append(title, note, ...nodes, error, actions);
  el.addEventListener('submit', event => {
    event.preventDefault();
    if (run.disabled) return;
    run.disabled = true;
    error.hidden = true;
    options.onRun(answers).catch((failure: unknown) => {
      error.textContent = failure instanceof Error && failure.message ? failure.message : t('apps.failed');
      error.hidden = false;
    }).finally(() => { run.disabled = false; });
  });
  return { el, focus: () => (controls[0] ?? run).focus() };
}
