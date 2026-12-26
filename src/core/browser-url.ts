// Address rules for the Browser tab: https anywhere, http only on this machine.

const LOOPBACK = /^(?:localhost|[a-z\d-]+(?:\.[a-z\d-]+)*\.localhost|127\.0\.0\.1|\[::1\])$/;

export type BrowserUrlError = 'invalid' | 'insecure' | 'self';

export type BrowserUrlResult = { url: string; local: boolean } | { error: BrowserUrlError };

/** @param hostname as produced by `URL` */
export function isLoopbackHost(hostname: string): boolean {
  return LOOPBACK.test(hostname);
}

const effectivePort = (url: URL): string => url.port || (url.protocol === 'https:' ? '443' : '80');

/** The app must never frame itself: a same-origin frame could reach out of its sandbox. */
function isOwnPage(url: URL, own: URL | null): boolean {
  if (!own) return false;
  if (url.origin === own.origin) return true;
  return isLoopbackHost(url.hostname) && isLoopbackHost(own.hostname) && effectivePort(url) === effectivePort(own);
}

/**
 * Turn typed text into an address the Browser tab may load. Accepts full URLs, `example.com/path`,
 * `localhost:5173`, and a bare port such as `5173`.
 * @param ownHref address of the running app
 */
export function resolveBrowserUrl(input: string | null | undefined, ownHref = ''): BrowserUrlResult {
  let text = String(input ?? '').trim();
  if (!text || /[\s\\]/.test(text)) return { error: 'invalid' };
  if (/^\d{2,5}$/.test(text)) text = `localhost:${text}`;
  const hasScheme = /^[a-z][a-z\d+.-]*:\/\//i.test(text);
  try {
    let url = new URL(hasScheme ? text : `https://${text}`);
    // Dev servers print 0.0.0.0, which browsers do not open reliably.
    if (url.hostname === '0.0.0.0') url.hostname = 'localhost';
    const local = isLoopbackHost(url.hostname);
    if (!hasScheme) {
      if (!local && !url.hostname.includes('.')) return { error: 'invalid' };
      if (local) url = new URL(url.href.replace(/^https:/, 'http:'));
    }
    if (url.username || url.password || !['http:', 'https:'].includes(url.protocol)) return { error: 'invalid' };
    if (url.protocol === 'http:' && !local) return { error: 'insecure' };
    if (isOwnPage(url, URL.canParse(ownHref) ? new URL(ownHref) : null)) return { error: 'self' };
    return { url: url.href, local };
  } catch {
    return { error: 'invalid' };
  }
}
