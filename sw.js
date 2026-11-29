// Cardex service worker: opens instantly and offline, and keeps car photos,
// map tiles and libraries on the phone so they load immediately the next time.
const VERSION = 'v100';
const SHELL = 'cardex-shell-' + VERSION;
const IMAGES = 'cardex-img';      // Wikipedia car photos
const TILES = 'cardex-tiles';     // map tiles
const LIBS = 'cardex-libs';       // fonts, Leaflet, TensorFlow model
const SHELL_FILES = ['./', 'index.html', 'app/', 'app/index.html', 'app/config.js', 'manifest.webmanifest', 'worker/names.js', 'icons/icon-192-v3.png', 'icons/icon-512-v3.png'];
const LIMITS = { [IMAGES]: 600, [TILES]: 800 };

self.addEventListener('install', e => {
  e.waitUntil(caches.open(SHELL).then(c => c.addAll(SHELL_FILES)));
  self.skipWaiting();
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(ks => Promise.all(
    ks.filter(k => k.startsWith('cardex-shell-') && k !== SHELL || k === 'cardex-v1' || /^cardex-v\d+$/.test(k)).map(k => caches.delete(k))
  )));
  self.clients.claim();
});

async function trim(name) {
  const max = LIMITS[name]; if (!max) return;
  const c = await caches.open(name), keys = await c.keys();
  for (let i = 0; i < keys.length - max; i++) await c.delete(keys[i]);
}
// Cache first: anything that never changes at the same URL.
async function cacheFirst(req, name) {
  const c = await caches.open(name);
  const hit = await c.match(req);
  if (hit) return hit;
  const res = await fetch(req);
  if (res.ok || res.type === 'opaque') { c.put(req, res.clone()); trim(name); }
  return res;
}
// Network first for the app itself so updates show up, with the cached copy offline.
async function networkFirst(req) {
  const c = await caches.open(SHELL);
  try {
    // Always ask the server for the newest version (GitHub lets phones reuse pages for 10 minutes otherwise).
    const res = await fetch(req, { cache: 'no-cache' });
    if (res.ok) c.put(req, res.clone());
    return res;
  } catch {
    return (await c.match(req)) || (await c.match(new URL(req.url).pathname.includes('/app/') ? 'app/index.html' : 'index.html'));
  }
}

self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  const h = url.hostname;
  if (url.origin === location.origin) return e.respondWith(networkFirst(req));
  if (h === 'upload.wikimedia.org' || h === 'thumb.wikimedia.org') return e.respondWith(cacheFirst(req, IMAGES));
  if (h === 'tile.openstreetmap.org') return e.respondWith(cacheFirst(req, TILES));
  if (h === 'fonts.gstatic.com' || h === 'unpkg.com' || h === 'cdn.jsdelivr.net' ||
      h === 'storage.googleapis.com' || h === 'tfhub.dev' || h === 'www.kaggle.com')
    return e.respondWith(cacheFirst(req, LIBS));
  if (h === 'fonts.googleapis.com') return e.respondWith(cacheFirst(req, LIBS));
  // Everything else (the Cardex server, Wikipedia lookups) goes straight to the network.
});
