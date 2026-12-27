const CACHE_PREFIX = 'openlabstock-pwa-assets-';
const CACHE_NAME = 'openlabstock-pwa-assets-v3';
const INSTALL_ASSETS = [
  '/icons/openlabstock-32-v2.png',
  '/icons/openlabstock-180-v2.png',
  '/icons/openlabstock-192-v2.png',
  '/icons/openlabstock-512-v2.png',
  '/icons/openlabstock-maskable-512-v2.png',
];
const INSTALL_PATHS = new Set(INSTALL_ASSETS);

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then((cache) => cache.addAll(INSTALL_ASSETS))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((names) => Promise.all(
        names
          .filter((name) => name.startsWith(CACHE_PREFIX) && name !== CACHE_NAME)
          .map((name) => caches.delete(name)),
      ))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const request = event.request;
  const url = new URL(request.url);
  if (request.method !== 'GET' || url.origin !== self.location.origin) return;
  if (request.mode === 'navigate' || url.pathname.startsWith('/api/')) return;
  if (!INSTALL_PATHS.has(url.pathname)) return;

  event.respondWith(
    caches.match(request, { ignoreSearch: true }).then((cached) => cached ?? fetch(request)),
  );
});
