// What the phone may keep. Chats, tokens and every /remote/ answer never enter the cache.
export const ASSET_CACHE = 'stasiunai-remote-assets-v1';
export const MAX_CACHED_ASSETS = 160;

/** Built files whose name changes with their content, so a cached copy is never outdated. */
export function isImmutableAsset(url: URL, origin: string): boolean {
  return url.origin === origin && /^\/chunk-[a-z0-9]{8}\.(?:js|css)$/.test(url.pathname);
}
