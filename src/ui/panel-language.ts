// Bind persistent panel labels without recreating terminal sessions, inputs, or previews.
import { t } from '../core/i18n/index.js';

type LabelParams = Record<string, string | number>;

const bindings = new WeakMap<Element, Map<string, { key: string, params?: LabelParams }>>();

export function panelLabel(node: HTMLElement, field: string, key: string, params?: LabelParams) {
  let labels = bindings.get(node);
  if (!labels) {
    labels = new Map();
    bindings.set(node, labels);
    node.classList.add('panel-language-label');
  }
  labels.set(field, { key, params });
  writeLabel(node, field, t(key, params));
}

function writeLabel(node: Element, field: string, value: string) {
  if (field === 'aria-label') node.setAttribute(field, value);
  else Object.assign(node, { [field]: value });
}

export function refreshPanelLabels(root: ParentNode) {
  for (const node of root.querySelectorAll('.panel-language-label')) {
    for (const [field, { key, params }] of bindings.get(node) ?? []) {
      writeLabel(node, field, t(key, params));
    }
  }
}
