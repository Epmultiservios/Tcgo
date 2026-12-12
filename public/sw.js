/* TcGo · Service Worker: la app abre sin cobertura (shell en caché + CDN en runtime).
 *
 * REGLA IMPORTANTE (Firebase Hosting con cleanUrls): /tarifas.html redirige a /tarifas. Chrome NO permite que un
 * service worker responda a una navegación con una respuesta "redirected" (da ERR_FAILED). Por eso:
 *   1) las URLs se normalizan SIN ".html" antes de pedir o guardar nada (así no hay redirección que seguir);
 *   2) por si aparece otra redirección, todo lo que se guarda o se devuelve pasa por clean() (copia no redirigida).
 * tests/sw.test.js vigila ambas cosas.
 */
const VER = 'tcgo-v15';
const SHELL = [
  './', 'ingesta', 'liquidacion', 'tarifas',
  'css/app.css', 'js/env.js', 'js/core.js', 'js/supabase-client.js', 'js/login-gate.js', 'js/geo-cache.js', 'js/routing-engine.js', 'js/ingesta-parser.js',
  'manifest.webmanifest', 'icon.svg'
];

/** Clave de caché / URL de red: mismo origen, sin query, sin .html (index.html -> /). */
function norm(u) {
  if (u.origin !== self.location.origin) return u.href;
  let p = u.pathname;
  if (/\/index\.html$/.test(p)) p = p.slice(0, -'index.html'.length);
  else if (/\.html$/.test(p)) p = p.slice(0, -'.html'.length);
  return u.origin + p;
}

/** Devuelve una copia NO redirigida (Chrome rechaza servir respuestas redirected a una navegación). */
function clean(res) {
  if (!res || !res.redirected) return Promise.resolve(res);
  return res.blob().then((b) => new Response(b, { status: res.status, statusText: res.statusText, headers: res.headers }));
}

self.addEventListener('install', (e) => {
  e.waitUntil(
    caches.open(VER)
      .then((c) => Promise.all(SHELL.map((u) => {
        const key = norm(new URL(u, self.location.href));
        return fetch(key, { cache: 'reload' }).then(clean).then((r) => { if (r && r.ok) return c.put(key, r); });
      })))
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
  const same = url.origin === self.location.origin;
  const key = norm(url);
  e.respondWith(
    caches.match(key).then((hit) => {
      const net = fetch(same ? key : req).then((res) => {
        if (res && (res.ok || res.type === 'opaque')) {
          clean(res.clone()).then((copy) => caches.open(VER).then((c) => c.put(key, copy)));
        }
        return clean(res);
      }).catch(() => hit);
      return hit ? clean(hit) : net;   // stale-while-revalidate (nunca una respuesta redirigida)
    })
  );
});
