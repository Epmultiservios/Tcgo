/* Protege contra el fallo ERR_FAILED de Chrome: un service worker no puede servir respuestas redirigidas.
 * Firebase (cleanUrls) redirige /x.html -> /x, así que (1) el SW nunca debe pedir/guardar URLs .html,
 * (2) nunca debe devolver una respuesta "redirected", (3) la app no debe enlazar a páginas .html. */
const fs = require('fs'), vm = require('vm'), path = require('path');
let fail = 0; const ok = (c, m) => { if (!c) { fail++; console.log('FAIL', m); } else console.log('ok  ', m); };
const root = path.join(__dirname, '..', 'public');

/* ---------- (3) enlaces y arranque sin .html ---------- */
const files = [];
(function walk(d) { fs.readdirSync(d).forEach((f) => { const p = path.join(d, f); if (fs.statSync(p).isDirectory()) walk(p); else if (/\.(html|js|webmanifest)$/.test(f) && f !== 'sw.js') files.push(p); }); })(root);
const bad = [];
files.forEach((f) => {
  const t = fs.readFileSync(f, 'utf8');
  t.split('\n').forEach((l, i) => {
    if (/href=["'][^"']*\.html/.test(l) || /\bstart_url["']?\s*:\s*["'][^"']*\.html/.test(l) || /(location\.href|location\.assign|location\.replace)\s*=?\s*\(?\s*['"][^'"]*\.html/.test(l) ||
        /\['[a-z]+', '[^']+', '[^']*\.html/.test(l)) bad.push(path.relative(root, f) + ':' + (i + 1));
  });
});
ok(bad.length === 0, 'ningún enlace interno ni start_url apunta a .html ' + bad.join(' '));

/* ---------- (1)(2) comportamiento del service worker ---------- */
const store = new Map(), handlers = {}, fetched = [];
const mkRedirected = (body) => { const r = new Response(body, { status: 200 }); Object.defineProperty(r, 'redirected', { value: true }); return r; };
const sandbox = {
  self: { location: { origin: 'https://t.web.app', href: 'https://t.web.app/sw.js' }, addEventListener: (t, f) => { handlers[t] = f; }, skipWaiting() {}, clients: { claim() {} } },
  caches: {
    open: async () => ({ put: async (k, r) => { store.set(String(k.url || k), r); } }),
    match: async (k) => store.get(String(k.url || k)),
    keys: async () => ['tcgo-v6'], delete: async () => true,
  },
  fetch: async (u) => {
    const url = String(u.url || u); fetched.push(url);
    const p = new URL(url, 'https://t.web.app/').pathname;
    if (/\.html$/.test(p)) return mkRedirected('redirigida');       // lo que haría Firebase con /x.html
    if (p === '/legacy') return mkRedirected('otra redirección');   // cualquier redirección inesperada
    return new Response('contenido ' + p, { status: 200 });
  },
  Response, URL, Promise, console,
};
vm.createContext(sandbox);
vm.runInContext(fs.readFileSync(path.join(root, 'sw.js'), 'utf8'), sandbox);

(async () => {
  let waited; await handlers.install({ waitUntil: (p) => { waited = p; } }); await waited;
  ok(store.size >= 10, 'install guarda el shell (' + store.size + ' entradas)');
  ok(![...store.values()].some((r) => r.redirected), 'nada de lo guardado en install está redirigido');
  ok(!fetched.some((u) => /\.html($|\?)/.test(u)), 'install nunca pide URLs .html');
  ok(store.has('https://t.web.app/tarifas') && store.has('https://t.web.app/'), 'se guardan /tarifas y / (sin .html)');

  const nav = async (u) => { let p; await handlers.fetch({ request: { method: 'GET', url: u, mode: 'navigate' }, respondWith: (x) => { p = x; } }); const r = await p; await new Promise((s) => setTimeout(s, 20)); return r; };
  for (const u of ['https://t.web.app/tarifas.html', 'https://t.web.app/index.html', 'https://t.web.app/ingesta.html?x=1', 'https://t.web.app/tarifas', 'https://t.web.app/']) {
    const r = await nav(u);
    ok(r && !r.redirected && r.status === 200, 'navegar a ' + u.replace('https://t.web.app', '') + ' devuelve respuesta no redirigida');
  }
  const r2 = await nav('https://t.web.app/legacy');
  ok(r2 && !r2.redirected, 'una redirección inesperada de la red se devuelve limpia');
  ok(!store.get('https://t.web.app/legacy').redirected, '…y se guarda limpia');
  ok(!fetched.slice(fetched.findIndex((u) => /tarifas$/.test(u)) + 1).some((u) => /\.html($|\?)/.test(u)), 'la red nunca recibe peticiones .html');
  console.log(fail ? 'FALLOS: ' + fail : 'TODO OK'); process.exit(fail ? 1 : 0);
})();
