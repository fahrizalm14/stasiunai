// Load a local library once, and let a later call retry a failed request.

const loading: Map<string, Promise<void>> = new Map();

/** @param path Relative path to a bundled asset. */
export function loadAssetOnce(path: string) {
  const known = loading.get(path);
  if (known) return known;
  const pending = new Promise<void>((resolve, reject) => {
    const node = path.endsWith('.css') ? document.createElement('link') : document.createElement('script');
    if (node instanceof HTMLLinkElement) {
      node.rel = 'stylesheet';
      node.href = path;
    } else {
      node.src = path;
      node.async = true;
    }
    node.onload = () => resolve();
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
