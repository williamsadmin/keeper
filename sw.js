// Chicken Keeper service worker — makes the app installable and works offline.
const CACHE = 'chicken-keeper-v13';
const SHELL = [
  './',
  './index.html',
  './offline.js',
  'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2',
  './manifest.webmanifest',
  './icon-192.png',
  './icon-512.png',
  './apple-touch-icon.png'
];

self.addEventListener('install', (e) => {
  e.waitUntil(
    caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  // The Supabase library: the saved copy straight away (so the app opens
  // offline), refreshed in the background for next time.
  if (url.href.startsWith('https://cdn.jsdelivr.net/npm/@supabase/supabase-js')) {
    e.respondWith(caches.open(CACHE).then((c) => c.match(req).then((cached) => {
      const fresh = fetch(req).then((res) => { if (res.ok) c.put(req, res.clone()); return res; });
      if (cached) { fresh.catch(() => {}); return cached; }
      return fresh;
    })));
    return;
  }
  if (url.origin !== self.location.origin) return;

  if (req.mode === 'navigate') {
    e.respondWith(
      fetch(req)
        .then((res) => {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put('./index.html', copy));
          return res;
        })
        .catch(() => caches.match('./index.html'))
    );
    return;
  }

  e.respondWith(caches.match(req).then((cached) => cached || fetch(req)));
});
