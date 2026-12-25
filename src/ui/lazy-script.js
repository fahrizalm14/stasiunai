// Loads a pinned third-party script once, on first use. Used for heavy renderers (Mermaid, KaTeX) so the
// chat only downloads them when an answer contains a diagram or a formula.

/** @type {Map<string, Promise<void>>} */
const loading = new Map();

/**
 * Load a classic script from an allowed CDN with Subresource Integrity.
 * Resolves once the script ran; rejects on network failure or integrity mismatch. A failed load is retried
 * on the next call.
 * @param {string} url Pinned https:// URL.
 * @param {string} integrity `sha384-…` digest of the file.
 * @returns {Promise<void>}
 */
export function loadScriptOnce(url, integrity) {
  const known = loading.get(url);
  if (known) return known;
  const pending = /** @type {Promise<void>} */ (new Promise((resolve, reject) => {
    if (!/^https:\/\//i.test(url)) {
      reject(new Error('Hanya URL https:// yang diizinkan.'));
      return;
    }
    const script = document.createElement('script');
    script.src = url;
    script.async = true;
    if (integrity) {
      script.integrity = integrity;
      script.crossOrigin = 'anonymous';
    }
    script.addEventListener('load', () => resolve());
    script.addEventListener('error', () => {
      script.remove();
      reject(new Error('Pustaka gagal dimuat.'));
    });
    document.head.appendChild(script);
  }));
  loading.set(url, pending);
  pending.catch(() => loading.delete(url));
  return pending;
}
