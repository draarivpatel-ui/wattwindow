// WattWindow service worker. Scoped cache: wattwindow-v4 prefix only.
// Never deletes unrelated caches on shared origins.

const CACHE_PREFIX = 'wattwindow-';
const CACHE_NAME = CACHE_PREFIX + 'v4-static';

const STATIC_ASSETS = [
  './',
  './index.html',
  './styles.css',
  './manifest.webmanifest',
  './src/app.js',
  './src/engine/presets.js',
  './src/engine/constraints.js',
  './src/engine/optimizer.js',
  './src/engine/ml-forecast.js',
  './src/engine/export.js',
  './src/engine/verdict.js',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(STATIC_ASSETS))
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((names) =>
      Promise.all(
        names
          .filter((name) => name.startsWith(CACHE_PREFIX) && name !== CACHE_NAME)
          .map((name) => caches.delete(name))
      )
    )
  );
  self.clients.claim();
});

self.addEventListener('fetch', (event) => {
  // Only handle GET requests for same-origin assets
  if (event.request.method !== 'GET') return;
  const url = new URL(event.request.url);
  if (url.origin !== location.origin) return;

  event.respondWith(
    caches.match(event.request).then((cached) => {
      if (cached) return cached;
      // Navigation requests get a network fallback (and cache the result).
      // All other requests must already be pre-cached; otherwise fail cleanly.
      if (event.request.mode === 'navigate') {
        return fetch(event.request)
          .then((response) => {
            if (response.ok) {
              const clone = response.clone();
              caches.open(CACHE_NAME).then((cache) => cache.put(event.request, clone));
            }
            return response;
          })
          .catch(() => caches.match('./index.html'));
      }
      return Response.error();
    })
  );
});
