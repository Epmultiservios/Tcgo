// Detección de entorno por hostname (mismo código en Pruebas y Real)
const fs = require('fs'); const vm = require('vm');
const src = fs.readFileSync(__dirname + '/../public/js/env.js', 'utf8');
function run(host) { const ctx = { location: { hostname: host } }; ctx.window = ctx; vm.createContext(ctx); vm.runInContext(src.replace(/\}\)\(typeof window[^\n]*/, '})(window);'), ctx); return ctx.TCGO_ENV; }
let fail = 0; const t = (n, c) => { console.log((c ? 'ok   ' : 'FAIL ') + n); if (!c) fail++; };
const T = run('tcgo-epmultiservios-test.web.app'), P = run('tcgo-epmultiservios.web.app'), L = run('localhost');
t('test.web.app -> pruebas/tcgo_test', T.test && T.schema === 'tcgo_test' && T.k('state_v1') === 'tcgo_test_state_v1');
t('real -> prod/public', !P.test && P.schema === 'public' && P.k('state_v1') === 'tcgo_prod_state_v1');
t('localhost -> pruebas', L.test && L.label === 'PRUEBAS');
console.log(fail ? fail + ' FALLOS' : 'TODO OK'); process.exit(fail ? 1 : 0);
