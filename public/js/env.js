/* TcGo · entorno (Pruebas / Real). MISMO código en ambos; solo cambia el hostname.
 *   host con "-test" o localhost  -> PRUEBAS: localStorage 'tcgo_test_*' + esquema Supabase 'tcgo_test'
 *   cualquier otro                -> REAL:    localStorage 'tcgo_prod_*' + esquema Supabase 'public'
 * Debe cargarse ANTES que core.js. */
(function (root) {
  'use strict';
  var h = String((root.location && root.location.hostname) || '').toLowerCase();
  var test = h.indexOf('-test') !== -1 || h === 'localhost' || h === '127.0.0.1' || h === '[::1]' || /\.localhost$/.test(h);
  var prefix = test ? 'tcgo_test_' : 'tcgo_prod_';
  var ENV = root.TCGO_ENV = {
    test: test,
    name: test ? 'test' : 'prod',
    label: test ? 'PRUEBAS' : 'REAL',
    prefix: prefix,
    schema: test ? 'tcgo_test' : 'public',
    k: function (name) { return prefix + name; },
  };
  if (!test || !root.document) return;
  function mark() {
    document.title = 'PRUEBAS · ' + document.title;
    var b = document.createElement('div');
    b.id = 'tcgoEnvBar';
    b.textContent = 'MODO PRUEBAS · datos de prueba, no reales';
    b.style.cssText = 'position:fixed;top:0;left:0;right:0;z-index:99999;height:16px;line-height:16px;background:#b45309;color:#fff;font:600 10px/16px system-ui,sans-serif;letter-spacing:.08em;text-align:center;pointer-events:none';
    document.body.appendChild(b);
    document.body.style.paddingTop = '16px';
    var hd = document.querySelector('header, .top, .bar');
    if (hd) { var c = document.createElement('span'); c.textContent = 'PRUEBAS'; c.style.cssText = 'margin-left:8px;padding:1px 6px;border-radius:8px;background:#b45309;color:#fff;font:700 10px system-ui'; hd.appendChild(c); }
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mark); else mark();
})(typeof window !== 'undefined' ? window : globalThis);
