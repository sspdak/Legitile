const CACHE_NAME = 'legitile-cache-v2';
const ASSETS_TO_CACHE = [
  '/',
  '/index.html',
  '/home.html',
  '/dash.html',
  '/tracker.html',
  '/search.html',
  '/report.html',
  '/overtime.html',
  '/linter.html',
  '/sidebar.html',
  '/app.js',
  '/manifest.json'
];

// 1. Install Event: Pre-cache app shell and activate immediately
self.addEventListener('install', event => {
  self.skipWaiting();
  event.waitUntil(
    caches.open(CACHE_NAME).then(cache => cache.addAll(ASSETS_TO_CACHE))
  );
});

// 2. Activate Event: Delete outdated caches (like legitile-cache-v1) and take control
self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys().then(keys =>
      Promise.all(
        keys.filter(key => key !== CACHE_NAME).map(key => caches.delete(key))
      )
    ).then(() => self.clients.claim())
  );
});

// 3. Fetch Event: Network-only for APIs, Network-first for HTML/JS so GitHub updates appear immediately
self.addEventListener('fetch', event => {
  if (
    event.request.method !== 'GET' ||
    event.request.url.includes('.workers.dev') ||
    event.request.url.includes('wslwebservices')
  ) {
    return;
  }

  event.respondWith(
    fetch(event.request)
      .then(networkResponse => {
        if (networkResponse && networkResponse.status === 200) {
          const responseClone = networkResponse.clone();
          caches.open(CACHE_NAME).then(cache => cache.put(event.request, responseClone));
        }
        return networkResponse;
      })
      .catch(() => {
        return caches.match(event.request).then(cachedResponse => {
          if (cachedResponse) return cachedResponse;
          if (event.request.mode === 'navigate') {
            return caches.match('/home.html');
          }
        });
      })
  );
});
