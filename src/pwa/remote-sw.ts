// Service worker of the phone client: reuses built files, handles offline page, and routes Web Push notifications.
import { ASSET_CACHE, MAX_CACHED_ASSETS, isImmutableAsset } from './asset-rules.js';
import { OPEN_CHAT_MESSAGE_TYPE, parsePushPayload, sameOriginNotificationUrl } from './push-rules.js';

interface WorkerEvent extends Event { waitUntil(work: Promise<unknown>): void }
interface WorkerFetchEvent extends WorkerEvent {
  readonly request: Request;
  respondWith(response: Promise<Response>): void;
}
interface WorkerPushData {
  json(): unknown;
  text(): string;
}
interface WorkerPushEvent extends WorkerEvent {
  readonly data: WorkerPushData | null;
}
interface WorkerNotification {
  readonly data?: Record<string, unknown>;
  close(): void;
}
interface WorkerNotificationEvent extends WorkerEvent {
  readonly notification: WorkerNotification;
}
interface WorkerWindowClient {
  readonly url: string;
  focus(): Promise<WorkerWindowClient>;
  postMessage(message: unknown): void;
}
interface WorkerScope {
  skipWaiting(): Promise<void>;
  registration: {
    showNotification(title: string, options?: NotificationOptions): Promise<void>;
  };
  clients: {
    claim(): Promise<void>;
    matchAll(options?: { type?: 'window'; includeUncontrolled?: boolean }): Promise<WorkerWindowClient[]>;
    openWindow(url: string): Promise<WorkerWindowClient | null>;
  };
  addEventListener(type: 'install' | 'activate', listener: (event: WorkerEvent) => void): void;
  addEventListener(type: 'fetch', listener: (event: WorkerFetchEvent) => void): void;
  addEventListener(type: 'push', listener: (event: WorkerPushEvent) => void): void;
  addEventListener(type: 'notificationclick', listener: (event: WorkerNotificationEvent) => void): void;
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

worker.addEventListener('push', event => {
  let raw: unknown = null;
  if (event.data) {
    try {
      raw = event.data.json();
    } catch {
      raw = null;
    }
  }
  const notice = parsePushPayload(raw);
  event.waitUntil(worker.registration.showNotification(notice.title, {
    body: notice.body,
    icon: '/icon-192.png',
    badge: '/icon-192.png',
    tag: notice.tag,
    data: { conversationId: notice.conversationId, url: notice.url },
  }));
});

worker.addEventListener('notificationclick', event => {
  event.notification.close();
  const data = event.notification.data ?? {};
  const conversationId = typeof data.conversationId === 'string' ? data.conversationId : null;
  const targetUrl = sameOriginNotificationUrl(data.url, conversationId, location.origin);
  event.waitUntil((async () => {
    const windows = await worker.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const client of windows) {
      let sameOrigin = false;
      try {
        sameOrigin = new URL(client.url).origin === location.origin;
      } catch {
        sameOrigin = false;
      }
      if (!sameOrigin) continue;
      await client.focus();
      if (conversationId) {
        client.postMessage({ type: OPEN_CHAT_MESSAGE_TYPE, conversationId });
      }
      return;
    }
    await worker.clients.openWindow(targetUrl);
  })());
});
