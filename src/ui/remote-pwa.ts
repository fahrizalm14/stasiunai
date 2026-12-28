// Lets the phone install the Remote page. The desktop app never calls this module.
function addHead(tag: 'link' | 'meta', attributes: Record<string, string>): void {
  const el = document.createElement(tag);
  for (const [name, value] of Object.entries(attributes)) el.setAttribute(name, value);
  document.head.append(el);
}

export function enableRemotePwa(): void {
  if (document.querySelector('link[rel="manifest"]')) return;
  addHead('link', { rel: 'manifest', href: '/remote.webmanifest' });
  addHead('link', { rel: 'apple-touch-icon', href: '/icon-180.png' });
  addHead('meta', { name: 'apple-mobile-web-app-title', content: 'StasiunAI' });
  addHead('meta', { name: 'mobile-web-app-capable', content: 'yes' });
  addHead('meta', { name: 'theme-color', content: '#ffffff', media: '(prefers-color-scheme: light)' });
  addHead('meta', { name: 'theme-color', content: '#070707', media: '(prefers-color-scheme: dark)' });
  if (!window.isSecureContext || !('serviceWorker' in navigator)) return;
  // The page works the same without the worker, only slower to reopen.
  navigator.serviceWorker.register('/remote-sw.js', { updateViaCache: 'none' }).catch(() => {});
}
