// Load a local library once, and let a later call retry a failed request.

/** @type {Map<string, Promise<void>>} */
const loading = new Map();

/** @param {string} path Relative path to a bundled asset. */
export function loadAssetOnce(path) {
  const known = loading.get(path);
  if (known) return known;
  const pending = new Promise((resolve, reject) => {
    const node = path.endsWith('.css') ? document.createElement('link') : document.createElement('script');
    if (node instanceof HTMLLinkElement) {
      node.rel = 'stylesheet';
      node.href = path;
    } else {
      node.src = path;
      node.async = true;
    }
    node.onload = () => resolve(undefined);
    node.onerror = () => {
      node.remove();
      reject(new Error('Pustaka gagal dimuat.'));
    };
    document.head.appendChild(node);
  });
  loading.set(path, pending);
  pending.catch(() => loading.delete(path));
  return pending;
}
