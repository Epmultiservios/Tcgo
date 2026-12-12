/* TcGo · geo-cache: normalización valenciano/castellano + geocodificación Photon con caché persistente.
 *
 *  - Nada de Nominatim/Overpass en vivo (rate-limit en móvil).
 *  - Photon (photon.komoot.io) sesgado por bbox al CP / municipio de cada paquete.
 *  - Caché en localStorage ('tcgo_geo_cache') + Supabase ('tcgo_geo_cache'): repetidas = 0 ms.
 *  - Concurrencia 4 y AbortController de 3,5 s por petición: la app nunca se congela.
 */
(function () {
  'use strict';
  const TcGo = window.TcGo;
  const util = TcGo.util;
  const ENV = (window.TCGO_ENV || { prefix: 'tcgo_prod_', schema: 'public', k: function (n) { return 'tcgo_prod_' + n; } });
  const LS_GEO = ENV.k('geo_cache');
  const LS_CP = ENV.k('cp_centers');
  const PHOTON = 'https://photon.komoot.io/api/';
  const CARTO = 'https://www.cartociudad.es/geocoder/api/geocoder/candidates';   // IGN/Cartociudad: callejero y portales oficiales de España
  const TIMEOUT = 3500, CARTO_TIMEOUT = 8000;

  /* =====================================================
   *  NORMALIZACIÓN
   * ===================================================== */
  const strip = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '');
  const SYN = {
    // tipos de vía
    carrer: 'calle', c: 'calle', cl: 'calle', calle: 'calle', carre: 'calle',
    avinguda: 'avenida', avda: 'avenida', av: 'avenida', avenida: 'avenida', avg: 'avenida',
    placa: 'plaza', pl: 'plaza', plz: 'plaza', plaza: 'plaza',
    cami: 'camino', cmno: 'camino', camino: 'camino', cm: 'camino',
    passeig: 'paseo', pg: 'paseo', paseo: 'paseo', ps: 'paseo',
    carretera: 'carretera', ctra: 'carretera', crta: 'carretera',
    travessia: 'travesia', travesia: 'travesia', urbanitzacio: 'urbanizacion', urb: 'urbanizacion',
    // valenciano -> castellano
    jaume: 'jaime', sant: 'san', sants: 'santos', vicent: 'vicente', espanya: 'espana', major: 'mayor',
    joan: 'juan', josep: 'jose', francesc: 'francisco', pere: 'pedro', lluis: 'luis', miquel: 'miguel',
    antoni: 'antonio', pau: 'pablo', andreu: 'andres', jordi: 'jorge', nou: 'nuevo', nova: 'nueva',
    vella: 'vieja', vell: 'viejo', esglesia: 'iglesia', mar: 'mar', cavallers: 'caballeros', germans: 'hermanos',
    germanies: 'germanias', reina: 'reina', rei: 'rey', ausias: 'ausias', dos: 'dos',
  };
  const DROP = new Set(['de', 'del', 'la', 'el', 'lo', 'los', 'las', 'les', 'els', 'dels', 'd', 'l', 'i', 'y', 'en', 'na', 'n', 'ses', 'sa']);
  const TITLES = new Set(['agent', 'alcalde', 'doctor', 'dr', 'dra', 'doctora', 'mestre', 'mestra', 'maestro', 'mossen', 'mn',
    'pintor', 'pintora', 'poeta', 'escriptor', 'escritor', 'cronista', 'musico', 'compositor']);
  const TYPE_WORDS = new Set(['calle', 'avenida', 'plaza', 'camino', 'paseo', 'carretera', 'travesia', 'urbanizacion', 'ronda']);
  const CONNECT = /^(de|del|d['’].*|la|el|los|las|les|dels|l['’].*)$/i;
  const NUM_MARK = /^(n|no|num|nº|n°|numero|número)\.?$/i;

  const norm = (TcGo.norm = {
    strip,
    text(s) {
      return strip(String(s || '').toLowerCase()).replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
    },
    /** Tokens canónicos de una calle (castellano, sin artículos ni títulos). */
    streetTokens(street) {
      const toks = norm.text(String(street || '').replace(/['’]/g, ' ')).split(' ').filter(Boolean);
      const out = [];
      toks.forEach((t) => {
        const m = SYN[t] || t;
        if (DROP.has(m) || TITLES.has(m)) return;
        out.push(m);
      });
      return out;
    },
    street(street) {
      const t = norm.streetTokens(street);
      return t.length ? t.join(' ') : norm.text(street);
    },
    /** "Carrer de Sant Roc, 40, 2º 3ª 46410 Sueca" -> {street, number, suffix, cp} */
    parseAddress(raw) {
      let s = String(raw || '').replace(/\([^)]*\)/g, ' ').replace(/\s+/g, ' ').trim();
      let cp = null;
      const m = s.match(/(^|[^\d])((?:0[1-9]|[1-4]\d|5[0-2])\d{3})(?!\d)/);
      if (m) { cp = m[2]; s = s.replace(m[2], ' ').replace(/\s+/g, ' ').trim(); }
      const parts = s.split(/\s*[,;]\s*/).filter(Boolean);
      let streetPart = parts[0] || '';
      const rest = parts.slice(1);
      let number = null, suffix = '';
      let toks = streetPart.split(' ').filter(Boolean);
      for (let i = 1; i < toks.length; i++) {
        const mm = toks[i].match(/^(\d{1,4})(bis|[a-zA-Z])?$/i);
        if (!mm) continue;
        if (toks[i + 1] && CONNECT.test(toks[i + 1])) continue; // "9 d'Octubre"
        number = mm[1]; suffix = (mm[2] || '').toLowerCase();
        let end = i;
        if (end > 0 && NUM_MARK.test(toks[end - 1])) end -= 1;
        streetPart = toks.slice(0, end).join(' ');
        break;
      }
      if (number == null && rest.length) {
        const t2 = rest[0].split(' ').filter(Boolean);
        if (t2.length) {
          let k = 0;
          if (NUM_MARK.test(t2[0]) && t2[1]) k = 1;
          const mm = (t2[k] || '').match(/^(\d{1,4})(bis|[a-zA-Z])?$/i);
          if (mm) { number = mm[1]; suffix = (mm[2] || '').toLowerCase(); }
        }
      }
      return { street: streetPart.replace(/[.,]+$/, '').trim(), number, suffix, cp };
    },
    display(pa) { return pa.street + (pa.number ? ', ' + pa.number + (pa.suffix || '') : ''); },
    /** Clave de PARADA: cp|calle_canónica|número  (sin piso/puerta). */
    addrKey(pa, cp) {
      return (cp || pa.cp || '?') + '|' + norm.street(pa.street) + '|' + (pa.number || '') + (pa.suffix || '');
    },
    /** Destinatario normalizado (mayúsculas/acentos fuera, tokens ordenados). */
    dest(s) {
      return norm.text(s).split(' ').filter(Boolean).sort().join(' ');
    },
    /** CP inferido de los 5 primeros dígitos del waybill Cainiao. */
    cpFromCode(code) {
      const d = String(code || '').replace(/\D/g, '');
      const cp = d.slice(0, 5);
      return /^(0[1-9]|[1-4]\d|5[0-2])\d{3}$/.test(cp) ? cp : null;
    },
    stripTitlesRaw(street) {
      return String(street || '').split(/\s+/).filter((w) => !TITLES.has(norm.text(w))).join(' ');
    },
  });

  /* similitud difusa por tokens (tolera "Catalan"/"Català") */
  function tokEq(a, b) {
    if (a === b) return true;
    if (a.length < 5 || b.length < 5 || Math.abs(a.length - b.length) > 1) return false;
    // distancia de edición <= 1
    let i = 0;
    while (i < a.length && i < b.length && a[i] === b[i]) i++;
    if (a.length === b.length) return a.slice(i + 1) === b.slice(i + 1);
    return a.length > b.length ? a.slice(i + 1) === b.slice(i) : b.slice(i + 1) === a.slice(i);
  }
  function dice(A, B) {
    if (!A.length || !B.length) return 0;
    const used = new Set();
    let m = 0;
    A.forEach((a) => {
      for (let i = 0; i < B.length; i++) if (!used.has(i) && tokEq(a, B[i])) { used.add(i); m++; break; }
    });
    return (2 * m) / (A.length + B.length);
  }

  /* =====================================================
   *  CACHÉ
   * ===================================================== */
  let cache = {};
  try { cache = JSON.parse(localStorage.getItem(LS_GEO)) || {}; } catch (e) { cache = {}; }
  try {
    // v2: Cartociudad pasa a ser la fuente principal. Se descartan las entradas dudosas de Photon (no las manuales ni las exactas).
    if (localStorage.getItem(LS_GEO + '_v') !== '2') {
      Object.keys(cache).forEach((k) => { const e = cache[k]; if (e && e.conf !== 'manual' && !(e.src === 'cartociudad') && !(e.conf === 'exact' && e.src === 'photon')) delete cache[k]; });
      localStorage.setItem(LS_GEO, JSON.stringify(cache)); localStorage.setItem(LS_GEO + '_v', '2');
    }
  } catch (e) { /* noop */ }
  let cpCenters = {};
  try { cpCenters = JSON.parse(localStorage.getItem(LS_CP)) || {}; } catch (e) { cpCenters = {}; }
  const neg = {}; // fallos de red (memoria, 10 min)
  const persist = util.debounce(() => {
    try { localStorage.setItem(LS_GEO, JSON.stringify(cache)); } catch (e) { /* lleno */ }
  }, 400);

  function put(key, entry, push) {
    cache[key] = entry;
    persist();
    if (push && TcGo.db) {
      TcGo.db.geoPush([{ key, cp: entry.cp || null, query: entry.q || null, lat: entry.lat, lng: entry.lng, conf: entry.conf, src: entry.src }]);
    }
  }
  const isDoubtful = (e) => (e.conf === 'manual' || e.conf === 'exact' ? false : e.conf === 'calle' ? !!e.num : true);

  /* =====================================================
   *  CENTROS DE CP (sesgo por municipio)
   * ===================================================== */
  const SEED = {
    '46410': { lat: 39.2028, lng: -0.3112, muni: 'Sueca', r: 0.09 },
    '46400': { lat: 39.1625, lng: -0.2523, muni: 'Cullera', r: 0.09 },
    '46680': { lat: 39.1917, lng: -0.4358, muni: 'Algemesí', r: 0.08 },
  };
  async function cpCenter(cp, signal) {
    if (!cp) return null;
    if (SEED[cp]) return SEED[cp];
    if (/^460(0[1-9]|1\d|2[0-6])$/.test(cp)) return { lat: 39.4699, lng: -0.3763, muni: 'Valencia', r: 0.1 };
    if (cpCenters[cp]) return cpCenters[cp];
    try {
      const j = await fetchJson(PHOTON + '?q=' + encodeURIComponent(cp + ' España') + '&limit=40', TIMEOUT, signal);
      const f = (j.features || []).filter((x) => x.properties && x.properties.postcode === cp);
      if (!f.length) return null;
      const lats = f.map((x) => x.geometry.coordinates[1]).sort((a, b) => a - b);
      const lngs = f.map((x) => x.geometry.coordinates[0]).sort((a, b) => a - b);
      const cnt = {};
      f.forEach((x) => { const c = x.properties.city || x.properties.county; if (c) cnt[c] = (cnt[c] || 0) + 1; });
      const muni = Object.keys(cnt).sort((a, b) => cnt[b] - cnt[a])[0] || '';
      const c = { lat: lats[lats.length >> 1], lng: lngs[lngs.length >> 1], muni, r: 0.08 };
      cpCenters[cp] = c;
      try { localStorage.setItem(LS_CP, JSON.stringify(cpCenters)); } catch (e) { /* noop */ }
      return c;
    } catch (e) { return null; }
  }

  async function fetchJson(url, ms, outer) {
    const ac = new AbortController();
    const t = setTimeout(() => ac.abort(), ms || TIMEOUT);
    const onAbort = () => ac.abort();
    if (outer) outer.addEventListener('abort', onAbort);
    try {
      const r = await fetch(url, { signal: ac.signal });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return await r.json();
    } finally {
      clearTimeout(t);
      if (outer) outer.removeEventListener('abort', onAbort);
    }
  }

  /* =====================================================
   *  GEOCODIFICACIÓN
   * ===================================================== */
  function pick(features, q) {
    let best = null;
    (features || []).forEach((f) => {
      const p = f.properties || {};
      const name = p.street || p.name || '';
      if (!name || !f.geometry) return;
      const sim = dice(norm.streetTokens(name), q.tokens);
      const hn = !!(p.housenumber && q.number && String(p.housenumber).replace(/\D/g, '') === q.number);
      const cpm = p.postcode && p.postcode === q.cp;
      const score = sim * 5 + (hn ? 3 : 0) + (cpm ? 1.5 : 0) - (p.housenumber && q.number && !hn ? 0.8 : 0);
      if (!best || score > best.score) {
        best = { score, sim, hn, lat: f.geometry.coordinates[1], lng: f.geometry.coordinates[0] };
      }
    });
    if (!best || best.sim < 0.5) return null;
    best.conf = best.hn && best.sim >= 0.7 ? 'exact' : best.sim >= 0.7 ? 'calle' : 'baja';
    return best;
  }

  const VIA = /^(calle|avenida|plaza|camino|paseo|ronda|carretera|travesia|urbanizacion|pasaje|callejon|glorieta|via|poligono|partida|sendero|rambla|bulevar)\s+/i;
  const base = (x) => strip(x).toLowerCase().replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();
  /** Elige el mejor candidato de Cartociudad para (calle, número, CP, municipio). */
  function cartoPick(list, q, muni) {
    let cands = [];
    (list || []).forEach((c) => {
      if (!c || c.lat == null || c.lng == null) return;
      if (q.cp && c.postalCode && c.postalCode !== q.cp && !(muni && base(c.muni) === base(muni))) return;
      if (!q.cp && muni && c.muni && base(c.muni) !== base(muni)) return;
      let name = String(c.address || '').split(',')[0].trim();
      name = name.replace(/\s+\d+\s*[A-Za-z]?$/, '').replace(VIA, '');
      const sim = dice(norm.streetTokens(name), q.tokens);
      if (sim < 0.6) return;
      cands.push({ c, sim, pn: c.type === 'portal' && c.portalNumber != null ? +c.portalNumber : null });
    });
    if (!cands.length) return null;
    const top = Math.max.apply(null, cands.map((x) => x.sim));
    cands = cands.filter((x) => x.sim >= top - 0.05);
    const want = q.number ? +q.number : null;
    let best = null;
    if (want != null) {
      const ex = cands.find((x) => x.pn === want);
      if (ex) best = { x: ex, conf: 'exact' };
      else {
        const withN = cands.filter((x) => x.pn != null).sort((a, b) => Math.abs(a.pn - want) - Math.abs(b.pn - want));
        if (withN.length) best = { x: withN[0], conf: 'calle' };
      }
    }
    if (!best) best = { x: cands[0], conf: top >= 0.7 ? 'calle' : 'baja' };
    return { lat: best.x.c.lat, lng: best.x.c.lng, conf: best.conf, sim: best.x.sim, score: best.x.sim * 5 + (best.conf === 'exact' ? 3 : 0), src: 'cartociudad' };
  }

  /**
   * Geocodifica UNA dirección. Siempre resuelve (nunca lanza ni se queda colgada).
   * @returns {{lat,lng,conf,doubtful,fromCache,ok,net,key}}
   */
  async function geocode(addrRaw, cpHint, opts) {
    opts = opts || {};
    const pa = norm.parseAddress(addrRaw);
    const cp = pa.cp || cpHint || null;
    const key = norm.addrKey(pa, cp);
    const hit = cache[key];
    if (hit) return { lat: hit.lat, lng: hit.lng, conf: hit.conf, doubtful: isDoubtful(hit), fromCache: true, ok: true, key };
    if (neg[key] && Date.now() - neg[key] < 600000) return { ok: false, net: true, key, conf: 'cp', doubtful: true };
    const center = await cpCenter(cp, opts.signal);
    if (!center) return { ok: false, key, conf: 'cp', doubtful: true, lat: null, lng: null, net: !navigator.onLine };

    const num = pa.number ? pa.number + (pa.suffix || '') : '';
    const place = center.muni || cp || '';
    const raw = [pa.street, num].filter(Boolean).join(' ');
    const variants = [
      raw + ', ' + place,
      [norm.stripTitlesRaw(pa.street), num].filter(Boolean).join(' ') + ', ' + place,
      [norm.street(pa.street), num].filter(Boolean).join(' ') + ', ' + place,
    ].filter((v, i, a) => a.indexOf(v) === i);

    const r = center.r || 0.09;
    const bbox = [center.lng - r, center.lat - r * 0.8, center.lng + r, center.lat + r * 0.8].join(',');
    const q = { tokens: norm.streetTokens(pa.street), number: pa.number, cp };
    let best = null, netFail = 0, src = 'photon';
    // 1) Cartociudad (oficial, con portales). Dos variantes como máximo.
    let cartoFail = 0, cartoTry = 0;
    for (const v of variants.slice(0, 2)) {
      if (opts.signal && opts.signal.aborted) break;
      cartoTry++;
      try {
        const j = await fetchJson(CARTO + '?q=' + encodeURIComponent(v) + '&limit=10&no_process=municipio', CARTO_TIMEOUT, opts.signal);
        const c = cartoPick(Array.isArray(j) ? j : [], q, center.muni);
        if (c && (!best || c.score > best.score)) { best = c; src = 'cartociudad'; }
        if (best && best.conf === 'exact') break;
      } catch (e) { cartoFail++; }
    }
    // 2) Photon sólo si Cartociudad no respondió o no encontró nada
    for (const v of (best ? [] : variants)) {
      if (opts.signal && opts.signal.aborted) break;
      try {
        const j = await fetchJson(PHOTON + '?q=' + encodeURIComponent(v) + '&limit=8&bbox=' + bbox +
          '&lat=' + center.lat + '&lon=' + center.lng, TIMEOUT, opts.signal);
        const c = pick(j.features, q);
        if (c && (!best || c.score > best.score)) best = c;
        if (best && best.conf !== 'baja') { src = 'photon'; break; } // suficiente
        if (best) src = 'photon';
      } catch (e) { netFail++; }
    }
    if (!best && cartoFail === cartoTry) netFail = Math.max(netFail, variants.length);
    if (best) {
      const entry = { lat: best.lat, lng: best.lng, conf: best.conf, src: best.src || src, cp, num: !!pa.number, q: variants[0], t: Date.now() };
      put(key, entry, true);
      return { lat: best.lat, lng: best.lng, conf: best.conf, doubtful: isDoubtful(entry), ok: true, key };
    }
    if (netFail === variants.length) neg[key] = Date.now();
    // Fallback: centro del municipio (NO se cachea; el pin queda dudoso 📍?)
    return { lat: center.lat, lng: center.lng, conf: 'cp', doubtful: true, ok: false, net: netFail === variants.length, key };
  }

  /**
   * Lote con concurrencia controlada. items: [{id, addr, cp}]
   * Las que están en caché resuelven al instante (0 ms) y no consumen red.
   */
  async function geocodeBatch(items, o) {
    o = o || {};
    const res = new Map();
    let done = 0;
    const total = items.length;
    const todo = [];
    items.forEach((it) => {
      const pa = norm.parseAddress(it.addr);
      const key = norm.addrKey(pa, pa.cp || it.cp);
      const hit = cache[key];
      if (hit) { res.set(it.id, { lat: hit.lat, lng: hit.lng, conf: hit.conf, doubtful: isDoubtful(hit), fromCache: true, ok: true, key }); done++; }
      else todo.push(it);
    });
    if (o.onProgress) o.onProgress(done, total);
    let i = 0;
    const worker = async () => {
      while (i < todo.length) {
        if (o.signal && o.signal.aborted) return;
        const it = todo[i++];
        res.set(it.id, await geocode(it.addr, it.cp, { signal: o.signal }));
        done++;
        if (o.onProgress) o.onProgress(done, total);
      }
    };
    await Promise.all(Array.from({ length: Math.min(o.concurrency || 4, todo.length) }, worker));
    return res;
  }

  /** "39.2016975, -0.3065477" (copiado de Google Maps) -> {lat,lng} | null */
  function parseLatLng(text) {
    const m = String(text || '').match(/(-?\d{1,2}(?:[.,]\d+)?)\s*[,;\s]\s*(-?\d{1,3}(?:[.,]\d+)?)/);
    if (!m) return null;
    const lat = parseFloat(m[1].replace(',', '.')), lng = parseFloat(m[2].replace(',', '.'));
    if (!isFinite(lat) || !isFinite(lng) || lat < 26 || lat > 45 || lng < -19 || lng > 6) return null;
    return { lat, lng };
  }

  /** Fija coordenadas manuales para una dirección (persisten en caché local + Supabase). */
  function setManual(addrRaw, cpHint, lat, lng) {
    const pa = norm.parseAddress(addrRaw);
    const cp = pa.cp || cpHint || null;
    const key = norm.addrKey(pa, cp);
    put(key, { lat, lng, conf: 'manual', src: 'manual', cp, num: !!pa.number, q: addrRaw, t: Date.now() }, true);
    return key;
  }

  /** Descarga de Supabase las calles ya resueltas de estos CP (sin pisar manuales locales). */
  async function pullRemote(cps) {
    if (!TcGo.db || !TcGo.db.configured() || !navigator.onLine) return 0;
    const rows = await TcGo.db.geoPull(cps);
    let n = 0;
    rows.forEach((r) => {
      if (cache[r.key] && cache[r.key].conf === 'manual') return;
      if (r.src === 'photon' && r.conf !== 'manual' && r.conf !== 'exact') return;   // Cartociudad manda
      if (!cache[r.key]) { cache[r.key] = { lat: r.lat, lng: r.lng, conf: r.conf, src: r.src, cp: r.cp, num: /\|\d/.test(r.key.split('|')[2] || ''), t: Date.now() }; n++; }
    });
    if (n) persist();
    return n;
  }

  TcGo.geo = {
    geocode, geocodeBatch, setManual, cartoPick, parseLatLng, cpCenter, pullRemote,
    lookup(addrRaw, cpHint) {
      const pa = norm.parseAddress(addrRaw);
      return cache[norm.addrKey(pa, pa.cp || cpHint)] || null;
    },
    size: () => Object.keys(cache).length,
    seedCP(cp, lat, lng, muni, r) { cpCenters[cp] = { lat, lng, muni: muni || '', r: r || 0.09 }; try { localStorage.setItem(LS_CP, JSON.stringify(cpCenters)); } catch (e) { /* noop */ } },
    _cache: () => cache,
  };
})();
