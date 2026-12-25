// Lazy-loaded CodeMirror 5.65.18 CDN assets with pinned SHA-512 SRI hashes.
// Mirrors src/ui/terminal-assets.js so the editor loads on demand and falls back offline.

export const CODEMIRROR_VERSION = '5.65.18';
export const CODEMIRROR_BASE = `https://cdnjs.cloudflare.com/ajax/libs/codemirror/${CODEMIRROR_VERSION}/`;

export const CODEMIRROR_CORE_ASSETS = {
  css: [
    {
      href: `${CODEMIRROR_BASE}codemirror.min.css`,
      integrity: 'sha512-uf06llspW44/LZpHzHT6qBOIVODjWtv4MxCricRxkzvopAlSWnTf6hpZTFxuuZcuNE9CBQhqE0Seu1CoRk84nQ==',
    },
    {
      href: `${CODEMIRROR_BASE}addon/dialog/dialog.min.css`,
      integrity: 'sha512-Vogm+Cii1SXP5oxWQyPdkA91rHB776209ZVvX4C/i4ypcfBlWVRXZGodoTDAyyZvO36JlTqDqkMhVKAYc7CMjQ==',
    },
  ],
  core: {
    src: `${CODEMIRROR_BASE}codemirror.min.js`,
    integrity: 'sha512-6cPYokihlrofMNApz7OXVQNObWjLiKGIBBb7+UB+AuMiRCLKmFKgrwms21sHq3bdFFZWpfHYRJBJvMFMPj1S9g==',
  },
  addons: [
    {
      src: `${CODEMIRROR_BASE}addon/edit/matchbrackets.min.js`,
      integrity: 'sha512-GSYCbN/le5gNmfAWVEjg1tKnOH7ilK6xCLgA7c48IReoIR2g2vldxTM6kZlN6o3VtWIe6fHu/qhwxIt11J8EBA==',
    },
    {
      src: `${CODEMIRROR_BASE}addon/edit/closebrackets.min.js`,
      integrity: 'sha512-tsjcYO5hFvViRssxiM7Jhd8601epWOx1He3Hl4yuI5dKKPxr43KxkOhc9GZeeqzlYJm9ABb7UPA9697NiqZZ7Q==',
    },
    {
      src: `${CODEMIRROR_BASE}addon/selection/active-line.min.js`,
      integrity: 'sha512-0sDhEPgX5DsfNcL5ty4kP6tR8H2vPkn40GwA0RYTshkbksURAlsRVnG4ECPPBQh7ZYU6S3rGvp5uhlGQUNrcmA==',
    },
    {
      src: `${CODEMIRROR_BASE}addon/dialog/dialog.min.js`,
      integrity: 'sha512-NAJeqwfpM7/nfX90EweQhjudb66diK3Y9mkBjb4xJ6wufuVqFVAjHd8mJW//CGHNR9cI8wUfDRJ0jtLzZ9v8Qg==',
    },
    {
      src: `${CODEMIRROR_BASE}addon/search/searchcursor.min.js`,
      integrity: 'sha512-+ZfZDC9gi1y9Xoxi9UUsSp+5k+AcFE0TRNjI0pfaAHQ7VZTaaoEpBZp9q9OvHdSomOze/7s5w27rcsYpT6xU6g==',
    },
    {
      src: `${CODEMIRROR_BASE}addon/search/search.min.js`,
      integrity: 'sha512-Mw3RqCUHTyvN3iSp5TSs731TiLqnKrxzyy2UVZv3+tJa524Rj7pBC7Ivv3ka2oDnkQwLOMHNDKU5nMJ16YRgrA==',
    },
    {
      src: `${CODEMIRROR_BASE}addon/mode/simple.min.js`,
      integrity: 'sha512-CGM6DWPHs250F/m90YZ9NEiEUhd9a4+u8wAzeKC6uHzZbYyt9/e2dLC5BGGB6Y0HtEdZQdSDYjDsoTyNGdMrMA==',
    },
  ],
};

/** @type {Record<string, { src: string, integrity: string, deps?: string[] }>} */
export const CODEMIRROR_MODE_ASSETS = {
  javascript: {
    src: `${CODEMIRROR_BASE}mode/javascript/javascript.min.js`,
    integrity: 'sha512-Cbz+kvn+l5pi5HfXsEB/FYgZVKjGIhOgYNBwj4W2IHP2y8r3AdyDCQRnEUqIQ+6aJjygKPTyaNT2eIihaykJlw==',
  },
  css: {
    src: `${CODEMIRROR_BASE}mode/css/css.min.js`,
    integrity: 'sha512-rQImvJlBa8MV1Tl1SXR5zD2bWfmgCEIzTieFegGg89AAt7j/NBEe50M5CqYQJnRwtkjKMmuYgHBqtD1Ubbk5ww==',
  },
  xml: {
    src: `${CODEMIRROR_BASE}mode/xml/xml.min.js`,
    integrity: 'sha512-LarNmzVokUmcA7aUDtqZ6oTS+YXmUKzpGdm8DxC46A6AHu+PQiYCUlwEGWidjVYMo/QXZMFMIadZtrkfApYp/g==',
  },
  htmlmixed: {
    src: `${CODEMIRROR_BASE}mode/htmlmixed/htmlmixed.min.js`,
    integrity: 'sha512-HN6cn6mIWeFJFwRN9yetDAMSh+AK9myHF1X9GlSlKmThaat65342Yw8wL7ITuaJnPioG0SYG09gy0qd5+s777w==',
    deps: ['xml', 'javascript', 'css'],
  },
  markdown: {
    src: `${CODEMIRROR_BASE}mode/markdown/markdown.min.js`,
    integrity: 'sha512-DmMao0nRIbyDjbaHc8fNd3kxGsZj9PCU6Iu/CeidLQT9Py8nYVA5n0PqXYmvqNdU+lCiTHOM/4E7bM/G8BttJg==',
    deps: ['xml'],
  },
  python: {
    src: `${CODEMIRROR_BASE}mode/python/python.min.js`,
    integrity: 'sha512-Vs2GKxnxnTQBRW7o2xXZ9A28njjmu5RToS42efiKNEWmikov0inZY522EtGVK5CcVo0M/FQwmXsTfl9skgRnvw==',
  },
  shell: {
    src: `${CODEMIRROR_BASE}mode/shell/shell.min.js`,
    integrity: 'sha512-HoC6JXgjHHevWAYqww37Gfu2c1G7SxAOv42wOakjR8csbTUfTB7OhVzSJ95LL62nII0RCyImp+7nR9zGmJ1wRQ==',
  },
  yaml: {
    src: `${CODEMIRROR_BASE}mode/yaml/yaml.min.js`,
    integrity: 'sha512-Prlj899DsOyGWU8noS4ZqQ8Z4jy+215JiZPxt/cT3ds3VqbwwsjSYZ64zCWQ/Z7AUZvymKGRllUSLPW5RKylNQ==',
  },
  sql: {
    src: `${CODEMIRROR_BASE}mode/sql/sql.min.js`,
    integrity: 'sha512-TZji/E4or1ciET62zt9IgnfFJPkMqV4EhZ8AfiRVZeq+yxCT5O+PomM7nkfttOwX/ckDwjPzevAUhKvXnHl7MA==',
  },
  go: {
    src: `${CODEMIRROR_BASE}mode/go/go.min.js`,
    integrity: 'sha512-5YKxIhAQM4lMOsLVv3DVxchtVpZLdu678uinpE4s6l9+Y4GnZk0s3793HQvm9LGVcGsrIu3dVCtTNWdTD10DtQ==',
  },
  rust: {
    src: `${CODEMIRROR_BASE}mode/rust/rust.min.js`,
    integrity: 'sha512-g3Nhw36S0p4ZJQcky87D5M+vZbFvLrgsHWYltUy5IW0zKbvi8GlPRjJSo2CyUyQiU01Ier7u+rBABDs3BawKyQ==',
  },
  clike: {
    src: `${CODEMIRROR_BASE}mode/clike/clike.min.js`,
    integrity: 'sha512-jcF10R6LSoLddMx32eEitiBfJ8icHBobh0Z7fwVewrKmNBBGM0B09oG3yxxnkIYwilUsXBbIcRN5jfmc6vSt9g==',
  },
  php: {
    src: `${CODEMIRROR_BASE}mode/php/php.min.js`,
    integrity: 'sha512-jZGz5n9AVTuQGhKTL0QzOm6bxxIQjaSbins+vD3OIdI7mtnmYE6h/L+UBGIp/SssLggbkxRzp9XkQNA4AyjFBw==',
    deps: ['htmlmixed', 'clike'],
  },
  ruby: {
    src: `${CODEMIRROR_BASE}mode/ruby/ruby.min.js`,
    integrity: 'sha512-kIWQdD2Oq6DBWghYgnP6MpRMCuPxBvSI8/UBo7yxVm1blEPnNxVkwypVXky2KmIUgN2oNN7yd5TCeXJ48e867A==',
  },
  toml: {
    src: `${CODEMIRROR_BASE}mode/toml/toml.min.js`,
    integrity: 'sha512-O6QYGRZVa6FLNVTWPdLXXiVC4pNCVA6NNVW29i7qHFprs/Wat4QrjSKjINcoCT+2IySTFmfIoIp2yZmWoafQsg==',
  },
  dockerfile: {
    src: `${CODEMIRROR_BASE}mode/dockerfile/dockerfile.min.js`,
    integrity: 'sha512-ch10u8TFk+imeVP39rlig1uTyAQxBafVS7bFfunMBg0xFcgAxJyuGtwxYfc+0Gb+ajeGrB/E8FAnww6BLjizAw==',
  },
  swift: {
    src: `${CODEMIRROR_BASE}mode/swift/swift.min.js`,
    integrity: 'sha512-HIdyPJdLGSemJqWgQyGnznVzLSHhXkIacwh/ituk0FLaxHYbiYf5Gz5WcGp8WcOQNNDlHUeFvBmy9e1nKw0Xqw==',
  },
};

/** @type {Record<string, { key: string, mode: string | { name: string, json?: boolean, typescript?: boolean }, label: string }>} */
const EXTENSION_MODES = {
  js: { key: 'javascript', mode: 'javascript', label: 'JavaScript' },
  mjs: { key: 'javascript', mode: 'javascript', label: 'JavaScript' },
  cjs: { key: 'javascript', mode: 'javascript', label: 'JavaScript' },
  jsx: { key: 'javascript', mode: 'javascript', label: 'JSX' },
  ts: { key: 'javascript', mode: { name: 'javascript', typescript: true }, label: 'TypeScript' },
  tsx: { key: 'javascript', mode: { name: 'javascript', typescript: true }, label: 'TSX' },
  json: { key: 'javascript', mode: { name: 'javascript', json: true }, label: 'JSON' },
  css: { key: 'css', mode: 'css', label: 'CSS' },
  scss: { key: 'css', mode: 'text/x-scss', label: 'SCSS' },
  sass: { key: 'css', mode: 'text/x-scss', label: 'Sass' },
  xml: { key: 'xml', mode: 'xml', label: 'XML' },
  svg: { key: 'xml', mode: 'xml', label: 'SVG' },
  html: { key: 'htmlmixed', mode: 'htmlmixed', label: 'HTML' },
  htm: { key: 'htmlmixed', mode: 'htmlmixed', label: 'HTML' },
  md: { key: 'markdown', mode: 'markdown', label: 'Markdown' },
  markdown: { key: 'markdown', mode: 'markdown', label: 'Markdown' },
  py: { key: 'python', mode: 'python', label: 'Python' },
  pyw: { key: 'python', mode: 'python', label: 'Python' },
  sh: { key: 'shell', mode: 'shell', label: 'Shell' },
  bash: { key: 'shell', mode: 'shell', label: 'Bash' },
  zsh: { key: 'shell', mode: 'shell', label: 'Zsh' },
  yml: { key: 'yaml', mode: 'yaml', label: 'YAML' },
  yaml: { key: 'yaml', mode: 'yaml', label: 'YAML' },
  sql: { key: 'sql', mode: 'text/x-sql', label: 'SQL' },
  go: { key: 'go', mode: 'go', label: 'Go' },
  rs: { key: 'rust', mode: 'rust', label: 'Rust' },
  c: { key: 'clike', mode: 'text/x-csrc', label: 'C' },
  h: { key: 'clike', mode: 'text/x-csrc', label: 'C Header' },
  cpp: { key: 'clike', mode: 'text/x-c++src', label: 'C++' },
  cc: { key: 'clike', mode: 'text/x-c++src', label: 'C++' },
  cxx: { key: 'clike', mode: 'text/x-c++src', label: 'C++' },
  hpp: { key: 'clike', mode: 'text/x-c++src', label: 'C++ Header' },
  java: { key: 'clike', mode: 'text/x-java', label: 'Java' },
  kt: { key: 'clike', mode: 'text/x-kotlin', label: 'Kotlin' },
  kts: { key: 'clike', mode: 'text/x-kotlin', label: 'Kotlin' },
  cs: { key: 'clike', mode: 'text/x-csharp', label: 'C#' },
  php: { key: 'php', mode: 'php', label: 'PHP' },
  rb: { key: 'ruby', mode: 'ruby', label: 'Ruby' },
  toml: { key: 'toml', mode: 'toml', label: 'TOML' },
  swift: { key: 'swift', mode: 'swift', label: 'Swift' },
};

const FILENAME_MODES = {
  dockerfile: { key: 'dockerfile', mode: 'dockerfile', label: 'Dockerfile' },
  makefile: { key: 'shell', mode: 'shell', label: 'Makefile' },
  '.gitignore': { key: 'shell', mode: 'shell', label: 'Gitignore' },
  '.worktreeinclude': { key: 'shell', mode: 'shell', label: 'Ignore' },
};

/**
 * Determine the CodeMirror mode descriptor and human-readable label for a file path.
 * @param {string} filePath
 * @returns {{ key: string | null, mode: string | { name: string, json?: boolean, typescript?: boolean } | null, label: string }}
 */
export function modeForPath(filePath) {
  const base = String(filePath || '').split('/').pop().toLowerCase();
  if (Object.hasOwn(FILENAME_MODES, base)) return FILENAME_MODES[base];
  const dot = base.lastIndexOf('.');
  if (dot > 0) {
    const ext = base.slice(dot + 1);
    if (Object.hasOwn(EXTENSION_MODES, ext)) return EXTENSION_MODES[ext];
  }
  return { key: null, mode: null, label: 'Plain Text' };
}

/** @type {Promise<any> | null} */
let corePromise = null;
/** @type {Map<string, Promise<void>>} */
const loadedAssets = new Map();

/**
 * Load a single stylesheet or script asset with SRI integrity verification.
 * @param {string} url
 * @param {string} integrity
 * @param {boolean} [stylesheet=false]
 * @returns {Promise<void>}
 */
function loadAsset(url, integrity, stylesheet = false) {
  if (loadedAssets.has(url)) return loadedAssets.get(url);
  const promise = /** @type {Promise<void>} */ (new Promise(/** @param {(value?: void) => void} resolve */ (resolve, reject) => {
    const node = /** @type {any} */ (document.createElement(stylesheet ? 'link' : 'script'));
    if (stylesheet) {
      node.rel = 'stylesheet';
      node.href = url;
    } else {
      node.src = url;
    }
    node.integrity = integrity;
    node.crossOrigin = 'anonymous';
    node.onload = () => resolve();
    node.onerror = () => {
      node.remove();
      reject(new Error('Gagal memuat aset editor kode (CodeMirror).'));
    };
    (document.head || document.documentElement).appendChild(node);
  }).catch(err => {
    loadedAssets.delete(url);
    throw err;
  }));
  loadedAssets.set(url, promise);
  return promise;
}

/**
 * Lazily load CodeMirror 5 core CSS, script, and essential addons.
 * @returns {Promise<any>}
 */
export function loadCodeMirrorCore() {
  if (corePromise) return corePromise;
  corePromise = (async () => {
    await Promise.all(CODEMIRROR_CORE_ASSETS.css.map(asset => loadAsset(asset.href, asset.integrity, true)));
    await loadAsset(CODEMIRROR_CORE_ASSETS.core.src, CODEMIRROR_CORE_ASSETS.core.integrity);
    await Promise.all(CODEMIRROR_CORE_ASSETS.addons.map(asset => loadAsset(asset.src, asset.integrity)));
    if (typeof window === 'undefined' || typeof /** @type {any} */ (window).CodeMirror !== 'function') {
      throw new Error('CodeMirror tidak tersedia setelah dimuat.');
    }
    return /** @type {any} */ (window).CodeMirror;
  })().catch(err => {
    corePromise = null;
    throw err;
  });
  return corePromise;
}

/**
 * Lazily load a CodeMirror 5 syntax mode and any prerequisite modes in dependency order.
 * @param {string | null} modeKey
 * @returns {Promise<void>}
 */
export async function loadCodeMirrorMode(modeKey) {
  if (!modeKey || !Object.hasOwn(CODEMIRROR_MODE_ASSETS, modeKey)) return;
  const asset = CODEMIRROR_MODE_ASSETS[modeKey];
  if (asset.deps?.length) {
    for (const dep of asset.deps) await loadCodeMirrorMode(dep);
  }
  await loadAsset(asset.src, asset.integrity);
}
