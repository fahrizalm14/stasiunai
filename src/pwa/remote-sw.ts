// Service worker of the phone client: reuses built files and explains a missing connection.
import { ASSET_CACHE, MAX_CACHED_ASSETS, isImmutableAsset } from './asset-rules.js';

interface WorkerEvent extends Event { waitUntil(work: Promise<unknown>): void }
interface WorkerFetchEvent extends WorkerEvent {
  readonly request: Request;
  respondWith(response: Promise<Response>): void;
}
interface WorkerScope {
  skipWaiting(): Promise<void>;
  clients: { claim(): Promise<void> };
  addEventListener(type: 'install' | 'activate', listener: (event: WorkerEvent) => void): void;
  addEventListener(type: 'fetch', listener: (event: WorkerFetchEvent) => void): void;
}

const worker = globalThis as unknown as WorkerScope;

const OFFLINE_PAGE = `<!doctype html><html lang="id"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>StasiunAI</title>
<style>:root{color-scheme:light dark}body{margin:0;min-height:100vh;display:grid;place-items:center;font:16px/1.5 system-ui,sans-serif}
main{padding:24px;max-width:320px;text-align:center}h1{font-size:18px}a{display:inline-block;padding:12px 20px;color:inherit}</style></head>
<body><main><h1>Mac tidak bisa dihubungi</h1><p>Periksa internet HP. Pastikan Mac menyala dan aplikasi StasiunAI terbuka.</p>
<a href="/">Coba lagi</a></main></body></html>`;

async function cachedAsset(request: Request): Promise<Response> {
  const cache = await caches.open(ASSET_CACHE);
  const hit = await cache.match(request);
  if (hit) return hit;
  const response = await fetch(request);
  if (response.ok) {
    // A full disk must not stop the page from loading.
    await cache.put(request, response.clone()).catch(() => {});
    const keys = await cache.keys();
    await Promise.all(keys.slice(0, Math.max(0, keys.length - MAX_CACHED_ASSETS)).map(key => cache.delete(key)));
  }
  return response;
}

async function openPage(request: Request): Promise<Response> {
  try {
    return await fetch(request);
  } catch {
    return new Response(OFFLINE_PAGE, { status: 503, headers: { 'Content-Type': 'text/html; charset=utf-8' } });
  }
}

worker.addEventListener('install', event => event.waitUntil(worker.skipWaiting()));

worker.addEventListener('activate', event => event.waitUntil((async () => {
  const names = await caches.keys();
  await Promise.all(names.filter(name => name !== ASSET_CACHE).map(name => caches.delete(name)));
  await worker.clients.claim();
})()));

worker.addEventListener('fetch', event => {
  const { request } = event;
  if (request.method !== 'GET') return;
  if (request.mode === 'navigate') event.respondWith(openPage(request));
  else if (isImmutableAsset(new URL(request.url), location.origin)) event.respondWith(cachedAsset(request));
});
