/* TcGo · Service Worker: la app abre sin cobertura (shell en caché + CDN en runtime) */
const VER = 'tcgo-v4';
const SHELL = [
  'index.html', 'ingesta.html', 'liquidacion.html', 'tarifas.html',
  'css/app.css', 'js/env.js', 'js/core.js', 'js/supabase-client.js', 'js/login-gate.js', 'js/geo-cache.js', 'js/routing-engine.js', 'js/ingesta-parser.js',
  'manifest.webmanifest', 'icon.svg'
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(VER).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== VER).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  // Nunca cachear APIs dinámicas (geocoding, rutas, Supabase)
  if (/photon\.komoot\.io|project-osrm\.org|supabase\.co/.test(url.host)) return;
  e.respondWith(
    caches.match(req, { ignoreSearch: true }).then((hit) => {
      const net = fetch(req).then((res) => {
        if (res && (res.ok || res.type === 'opaque')) {
          const copy = res.clone();
          caches.open(VER).then((c) => c.put(req, copy));
        }
        return res;
      }).catch(() => hit);
      return hit || net;   // stale-while-revalidate
    })
  );
});
