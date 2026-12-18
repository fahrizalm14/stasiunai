// Bind persistent panel labels without recreating terminal sessions, inputs, or previews.
import { t } from '../core/i18n/index.js';

const bindings = new WeakMap();

/**
 * @param {HTMLElement} node
 * @param {string} field
 * @param {string} key
 * @param {Record<string, string | number>} [params]
 */
export function panelLabel(node, field, key, params) {
  let labels = bindings.get(node);
  if (!labels) {
    labels = new Map();
    bindings.set(node, labels);
    node.classList.add('panel-language-label');
  }
  labels.set(field, { key, params });
  writeLabel(node, field, t(key, params));
}

function writeLabel(node, field, value) {
  if (field === 'aria-label') node.setAttribute(field, value);
  else node[field] = value;
}

export function refreshPanelLabels(root) {
  for (const node of root.querySelectorAll('.panel-language-label')) {
    for (const [field, { key, params }] of bindings.get(node) ?? []) {
      writeLabel(node, field, t(key, params));
    }
  }
}
