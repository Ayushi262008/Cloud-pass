// Keeps the Kanpur page available offline (network first, cache as backup).
const FILES = ['/kanpur.html', '/kanpur.js'];
self.addEventListener('install', (e) => e.waitUntil(caches.open('kanpur-v1').then((c) => c.addAll(FILES))));
self.addEventListener('fetch', (e) => {
  if (!FILES.includes(new URL(e.request.url).pathname)) return;
  e.respondWith(fetch(e.request).then((res) => {
    if (res.ok) { const copy = res.clone(); caches.open('kanpur-v1').then((c) => c.put(e.request, copy)); }
    return res;
  }).catch(() => caches.match(e.request)));
});
