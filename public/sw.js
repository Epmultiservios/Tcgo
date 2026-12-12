/* TcGo · Service Worker: la app abre sin cobertura (shell en caché + CDN en runtime) */
const VER = 'tcgo-v6';
const SHELL = [
  'index.html', 'ingesta.html', 'liquidacion.html', 'tarifas.html',
  'css/app.css', 'js/env.js', 'js/core.js', 'js/supabase-client.js', 'js/login-gate.js', 'js/geo-cache.js', 'js/routing-engine.js', 'js/ingesta-parser.js',
  'manifest.webmanifest', 'icon.svg'
];

/* Firebase (cleanUrls) redirige /tarifas.html -> /tarifas. Chrome NO permite que un service worker responda a una
 * navegación con una respuesta "redirected" (ERR_FAILED), así que siempre se guarda y se sirve una copia limpia. */
function clean(res) {
  if (!res || !res.redirected) return Promise.resolve(res);
  return res.blob().then((b) => new Response(b, { status: res.status, statusText: res.statusText, headers: res.headers }));
}

self.addEventListener('install', (e) => {
  e.waitUntil(
    caches.open(VER)
      .then((c) => Promise.all(SHELL.map((u) => fetch(u, { cache: 'reload' }).then(clean).then((r) => { if (r && r.ok) return c.put(u, r); }))))
      .then(() => self.skipWaiting())
  );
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
          clean(res.clone()).then((copy) => caches.open(VER).then((c) => c.put(req, copy)));
        }
        return res;
      }).catch(() => hit);
      return hit ? clean(hit) : net;   // stale-while-revalidate (nunca una respuesta redirigida)
    })
  );
});
