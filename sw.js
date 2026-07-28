// Offline app-shell cache. Live train data is always fetched from the network
// and never cached (it must be real-time), but the app itself loads offline.
const CACHE = 't-map-v5';
const SHELL = [
  './',
  './index.html',
  './styles.css',
  './manifest.webmanifest',
  './src/app.js',
  './src/render.js',
  './src/api.js',
  './src/data.js',
  './src/cr-geometry.js',
  './src/traveltimes.js',
  './src/basemap.js',
  './src/landmarks.js',
  './icons/icon.svg',
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  // Never cache API calls — always go to network for live data.
  if (url.hostname.endsWith('mbta.com')) return;
  if (e.request.method !== 'GET') return;
  // Stale-while-revalidate: serve the cached shell instantly (offline-capable),
  // but refresh it from the network in the background so edits/updates are
  // picked up on the next load instead of being masked forever by the cache.
  e.respondWith(
    caches.match(e.request).then((hit) => {
      const network = fetch(e.request).then((res) => {
        const copy = res.clone();
        caches.open(CACHE).then((c) => c.put(e.request, copy)).catch(() => {});
        return res;
      }).catch(() => hit || caches.match('./index.html'));
      return hit || network;
    })
  );
});
