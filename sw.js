const CACHE_NAME = 'malaz-firebase-v5';
const ASSETS = [
  './',
  './index.html',
  './auth.css',
  './firebase-config.js',
  './firebase-sync.js',
  './manifest.json',
  './assets/logo.webp',
  './assets/wordmark.webp',
  './assets/tagline.webp',
];

self.addEventListener('install', event => {
  event.waitUntil(
    caches.open(CACHE_NAME).then(cache => cache.addAll(ASSETS)).catch(() => {})
  );
  self.skipWaiting();
});

self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys().then(keys =>
      Promise.all(keys.filter(k => k !== CACHE_NAME).map(k => caches.delete(k)))
    )
  );
  self.clients.claim();
});

self.addEventListener('fetch', event => {
  const url = new URL(event.request.url);
  if (event.request.method !== 'GET' || url.origin !== self.location.origin) {
    return;
  }
  event.respondWith(
    fetch(event.request)
      .then(res => {
        if (res && res.ok) {
          const copy = res.clone();
          caches.open(CACHE_NAME).then(cache => cache.put(event.request, copy)).catch(() => {});
        }
        return res;
      })
      .catch(() => caches.match(event.request))
  );
});

self.addEventListener('notificationclick', event => {
  event.notification.close();
  const targetHash = (event.notification.data && event.notification.data.hash) || '#rs';
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(clients => {
      for (const client of clients) {
        if ('focus' in client) {
          client.focus();
          client.postMessage({ type: 'malaz-open-hash', hash: targetHash });
          return;
        }
      }
      if (self.clients.openWindow) {
        return self.clients.openWindow('./' + targetHash);
      }
    })
  );
});
