// WattWindow service worker. Scoped cache: wattwindow-v18 prefix only.
// Never deletes unrelated caches on shared origins.

const CACHE_PREFIX = 'wattwindow-';
const CACHE_NAME = CACHE_PREFIX + 'v18-static';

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
  './src/engine/csv.js',
  './src/engine/verdict.js',
  './src/engine/attribution.js',
  './src/engine/pareto.js',
  './src/engine/resilience.js',
  './src/engine/sensitivity.js',
  './src/engine/shocks.js',
  './share.js',
  './print-card.js',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then((cache) => cache.addAll(STATIC_ASSETS))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((names) =>
        Promise.all(
          names
            .filter((name) => name.startsWith(CACHE_PREFIX) && name !== CACHE_NAME)
            .map((name) => caches.delete(name))
        )
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  // Only handle GET requests for same-origin assets
  if (event.request.method !== 'GET') return;
  const url = new URL(event.request.url);
  if (url.origin !== location.origin) return;

  // Every cache read and write goes through this one scoped handle; there is
  // no origin-wide caches.match() anywhere in this worker. The whole pipeline
  // is constructed synchronously during dispatch so event.waitUntil() below
  // is registered before any .then() callback runs (waitUntil throws
  // InvalidStateError when called after dispatch finishes).
  const pipeline = caches.open(CACHE_NAME).then((cache) =>
    cache.match(event.request, { ignoreSearch: true }).then((cached) => {
      if (cached) return { response: cached, pendingWrite: null };
      // Navigation requests get a network fallback (and cache the result).
      // All other requests must already be pre-cached; otherwise fail cleanly.
      if (event.request.mode !== 'navigate') {
        return { response: Response.error(), pendingWrite: null };
      }
      return fetch(event.request).then(
        (response) => ({
          response,
          pendingWrite: response.ok ? cache.put(event.request, response.clone()) : null,
        }),
        () =>
          cache.match('./index.html', { ignoreSearch: true }).then((fallback) => ({
            response: fallback,
            pendingWrite: null,
          }))
      );
    })
  );

  // Registered synchronously during dispatch, never inside .then(). The
  // chain flattens pendingWrite, so the worker stays alive until any
  // cache.put() settles. No fire-and-forget cache writes.
  event.waitUntil(pipeline.then((result) => result.pendingWrite || undefined));

  event.respondWith(pipeline.then((result) => result.response));
});
