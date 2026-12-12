/* TcGo · routing-engine
 *
 *  1) Modelo: Parada física -> Entregas (dirección + destinatario) -> Paquetes
 *  2) Planificación 100 % matemática y determinista (NUNCA LLM ni orden alfabético):
 *       OSRM Table API ASIMÉTRICA (T[i][j] != T[j][i]) por bloques  ->  sectorización (k-means)
 *       -> orden de sectores -> Vecino Más Cercano asimétrico -> 2-opt + Or-opt direccionales.
 *     Si OSRM falla: matriz haversine determinista + aviso claro + reintento. Jamás alfabético.
 *  3) Sacas = tramos consecutivos de la ruta, equilibrados por nº de paquetes.
 *  4) Numeración estable: paquetes sin dirección NO ocupan numeración; las altas posteriores
 *     se insertan en la ruta (inserción más barata) con número nuevo SIN renumerar las existentes.
 */
(function () {
  'use strict';
  const TcGo = window.TcGo;
  const util = TcGo.util, norm = TcGo.norm, store = TcGo.store;

  /* =====================================================
   *  MODELO
   * ===================================================== */
  const Model = (TcGo.model = {});

  /** Calcula stopKey / entregaKey de cada paquete (dirección + destinatario). */
  Model.assignKeys = function (j) {
    const phoneCount = {};
    const pk = j.paquetes || [];
    pk.forEach((p) => {
      const addr = String(p.addr || '').trim();
      const pa = addr ? norm.parseAddress(addr) : null;
      if (!pa || !pa.street) {
        p.stopKey = null; p.entregaKey = null; p._pa = null;
        p.cp = norm.cpFromCode(p.codigo) || p.cp || null;
        return;
      }
      p.cp = pa.cp || norm.cpFromCode(p.codigo) || p.cp || null;
      p.stopKey = norm.addrKey(pa, p.cp);
      p._disp = norm.display(pa);
      if (!norm.dest(p.dest)) {
        const ph = util.phone(p.tel);
        if (ph) { const k = p.stopKey + '|' + ph; phoneCount[k] = (phoneCount[k] || 0) + 1; }
      }
    });
    pk.forEach((p) => {
      if (!p.stopKey) return;
      const d = norm.dest(p.dest);
      if (d) p.entregaKey = p.stopKey + '|d:' + d;
      else {
        const ph = util.phone(p.tel);
        // Sin nombre: entrega independiente, salvo que comparta teléfono con otro paquete de la misma dirección
        p.entregaKey = ph && phoneCount[p.stopKey + '|' + ph] > 1 ? p.stopKey + '|t:' + ph : p.stopKey + '|p:' + p.id;
      }
    });
  };

  Model.stop = (j, key) => (j.paradas || []).find((s) => s.key === key) || null;

  /** Entregas de una parada: [{key, letter, dest, phone, pkgs, ent, estado}] */
  Model.deliveries = function (j, stopKey) {
    const groups = new Map();
    (j.paquetes || []).forEach((p) => {
      if (p.stopKey !== stopKey) return;
      if (!groups.has(p.entregaKey)) groups.set(p.entregaKey, []);
      groups.get(p.entregaKey).push(p);
    });
    const arr = Array.from(groups, ([key, pkgs]) => {
      const ent = store.entrega(j, key);
      return {
        key, pkgs, ent, estado: ent.estado,
        dest: (pkgs.find((p) => p.dest) || {}).dest || '',
        phone: (pkgs.find((p) => p.tel) || {}).tel || '',
        t: Math.min.apply(null, pkgs.map((p) => p.addedAt || 0)),
      };
    });
    arr.sort((a, b) => a.t - b.t || String(a.key).localeCompare(String(b.key)));
    arr.forEach((d, i) => { d.letter = arr.length > 1 ? String.fromCharCode(65 + (i % 26)) : ''; });
    return arr;
  };

  /** Etiqueta actual de un paquete: {saca, parada, letter, text} (null si sin ubicar). */
  Model.label = function (j, p) {
    const s = p.stopKey && Model.stop(j, p.stopKey);
    if (!s || s.num == null) return null;
    const d = Model.deliveries(j, s.key).find((x) => x.key === p.entregaKey);
    const letter = d ? d.letter : '';
    return { saca: s.saca, parada: s.num, letter, text: s.num + letter };
  };

  /** Paquetes ya escaneados cuya etiqueta cambió tras recalcular: [{p, from, to}] */
  Model.relabels = function (j) {
    const out = [];
    (j.paquetes || []).forEach((p) => {
      if (!p.scanned || !p.labelAtScan) return;
      const to = Model.label(j, p);
      if (!to) return;
      if (to.parada !== p.labelAtScan.parada || to.saca !== p.labelAtScan.saca) out.push({ p, from: p.labelAtScan, to });
    });
    return out;
  };

  /** Repartidor de un paquete: el asignado a mano o el de su saca (j.asign = {saca: user_id}). */
  Model.repOf = function (j, p) {
    if (p.repartidor) return p.repartidor;
    const l = Model.label(j, p);
    return (l && j.asign && j.asign[l.saca]) || null;
  };
  /** Cuántos paquetes lleva cada repartidor: {user_id|'': n}. */
  Model.repCounts = function (j) {
    const o = {}; (j.paquetes || []).forEach((p) => { const r = Model.repOf(j, p) || ''; o[r] = (o[r] || 0) + 1; }); return o;
  };
  Model.sortedStops = (j) => (j.paradas || []).slice().sort((a, b) => (a.order == null ? 1e9 : a.order) - (b.order == null ? 1e9 : b.order));
  Model.stopPkgCount = (j, s) => (j.paquetes || []).filter((p) => p.stopKey === s.key).length;
  Model.noAddress = (j) => (j.paquetes || []).filter((p) => !p.stopKey);

  /* =====================================================
   *  MATRIZ ASIMÉTRICA (OSRM Table por bloques) + fallback
   * ===================================================== */
  const FALLBACK_MPS = 8.3; // ~30 km/h
  function haversineMatrix(nodes) {
    const N = nodes.length;
    const T = Array.from({ length: N }, () => new Float64Array(N));
    for (let i = 0; i < N; i++) for (let j = 0; j < N; j++) if (i !== j) T[i][j] = (util.haversine(nodes[i], nodes[j]) * 1.35) / FALLBACK_MPS;
    return T;
  }

  async function osrmFetch(url, ms) {
    const ac = new AbortController();
    const t = setTimeout(() => ac.abort(), ms);
    try {
      const r = await fetch(url, { signal: ac.signal });
      if (!r.ok) throw new Error('OSRM HTTP ' + r.status);
      const j = await r.json();
      if (j.code !== 'Ok') throw new Error('OSRM ' + j.code);
      return j;
    } finally { clearTimeout(t); }
  }

  /** El servidor público limita a 100 coordenadas por petición -> se trocea en bloques de 48. */
  async function osrmMatrix(nodes, base, onProgress) {
    const N = nodes.length, B = 48;
    const chunks = [];
    for (let i = 0; i < N; i += B) chunks.push(Array.from({ length: Math.min(B, N - i) }, (_, k) => i + k));
    const T = Array.from({ length: N }, () => new Float64Array(N).fill(NaN));
    const jobs = [];
    chunks.forEach((a) => chunks.forEach((b) => jobs.push([a, b])));
    let done = 0, next = 0;
    const run = async () => {
      while (next < jobs.length) {
        const [a, b] = jobs[next++];
        const idxs = a === b ? a : a.concat(b);
        const coords = idxs.map((i) => nodes[i].lng.toFixed(6) + ',' + nodes[i].lat.toFixed(6)).join(';');
        const src = a.map((_, k) => k).join(';');
        const dst = (a === b ? a.map((_, k) => k) : b.map((_, k) => a.length + k)).join(';');
        const url = base.replace(/\/$/, '') + '/table/v1/driving/' + coords + '?annotations=duration&sources=' + src + '&destinations=' + dst;
        let lastErr;
        for (let attempt = 0; attempt < 3; attempt++) {
          try {
            const j = await osrmFetch(url, 12000);
            j.durations.forEach((row, r) => row.forEach((v, c) => { T[a[r]][b[c]] = v == null ? NaN : v; }));
            lastErr = null; break;
          } catch (e) { lastErr = e; await util.sleep(350 * (attempt + 1)); }
        }
        if (lastErr) throw lastErr;
        done++;
        if (onProgress) onProgress(done, jobs.length);
      }
    };
    await Promise.all(Array.from({ length: Math.min(3, jobs.length) }, run));
    // Celdas inalcanzables -> penalización alta basada en distancia (sin simetrizar el resto)
    for (let i = 0; i < N; i++) for (let j = 0; j < N; j++) {
      if (i === j) T[i][j] = 0;
      else if (!isFinite(T[i][j])) T[i][j] = (util.haversine(nodes[i], nodes[j]) * 3) / FALLBACK_MPS + 300;
    }
    return T;
  }

  /* =====================================================
   *  SOLVER: sectorización + NN asimétrico + 2-opt + Or-opt
   *  Nodos: 0 = inicio (GPS), 1..n = paradas, n+1 = destino final
   * ===================================================== */
  function tourCost(p, T) { let c = 0; for (let i = 0; i < p.length - 1; i++) c += T[p[i]][p[i + 1]]; return c; }

  function prefix(p, T) {
    const m = p.length, F = new Float64Array(m), R = new Float64Array(m);
    for (let k = 1; k < m; k++) { F[k] = F[k - 1] + T[p[k - 1]][p[k]]; R[k] = R[k - 1] + T[p[k]][p[k - 1]]; }
    return { F, R };
  }

  /** 2-opt direccional: el coste del tramo invertido se calcula con T[j][i] (asimétrico). */
  function twoOpt(p, T) {
    const m = p.length;
    let improved = false;
    let { F, R } = prefix(p, T);
    for (let i = 1; i < m - 2; i++) {
      for (let j = i + 1; j < m - 1; j++) {
        const a = p[i - 1], b = p[i], c = p[j], d = p[j + 1];
        const oldC = T[a][b] + (F[j] - F[i]) + T[c][d];
        const newC = T[a][c] + (R[j] - R[i]) + T[b][d];
        if (newC < oldC - 1e-9) {
          for (let l = i, r = j; l < r; l++, r--) { const t = p[l]; p[l] = p[r]; p[r] = t; }
          ({ F, R } = prefix(p, T));
          improved = true;
        }
      }
    }
    return improved;
  }

  /** Or-opt direccional: mueve segmentos de 1-3 paradas (con o sin inversión). */
  function orOpt(p, T) {
    const m = p.length;
    let improved = false;
    let { F, R } = prefix(p, T);
    for (let len = 1; len <= 3; len++) {
      for (let i = 1; i + len <= m - 1; i++) {
        const s0 = p[i], sl = p[i + len - 1], prev = p[i - 1], next = p[i + len];
        const rem = T[prev][s0] + T[sl][next] - T[prev][next];
        const inner = F[i + len - 1] - F[i], innerR = R[i + len - 1] - R[i];
        let bestD = -1e-9, bk = -1, brev = false;
        for (let k = 0; k < m - 1; k++) {
          if (k >= i - 1 && k <= i + len - 1) continue;
          const q = p[k], r = p[k + 1], base = T[q][r];
          const fwd = T[q][s0] + T[sl][r] - base - rem;
          const rev = T[q][sl] + T[s0][r] - base + (innerR - inner) - rem;
          if (fwd < bestD) { bestD = fwd; bk = k; brev = false; }
          if (rev < bestD) { bestD = rev; bk = k; brev = true; }
        }
        if (bk >= 0) {
          const seg = p.slice(i, i + len);
          if (brev) seg.reverse();
          const rest = p.slice(0, i).concat(p.slice(i + len));
          const qIdx = bk < i ? bk : bk - len;
          rest.splice(qIdx + 1, 0, ...seg);
          for (let x = 0; x < m; x++) p[x] = rest[x];
          ({ F, R } = prefix(p, T));
          improved = true;
        }
      }
    }
    return improved;
  }

  function kmeans(pts, k, seed) {
    const d2 = (a, b) => (a.x - b.x) ** 2 + (a.y - b.y) ** 2;
    const cent = [pts[seed]];
    while (cent.length < k) {
      let bi = 0, bd = -1;
      pts.forEach((p, i) => { const d = Math.min.apply(null, cent.map((c) => d2(p, c))); if (d > bd) { bd = d; bi = i; } });
      cent.push(pts[bi]);
    }
    let asg = new Array(pts.length).fill(0);
    for (let it = 0; it < 25; it++) {
      let changed = false;
      pts.forEach((p, i) => {
        let bc = 0, bd = Infinity;
        cent.forEach((c, ci) => { const d = d2(p, c); if (d < bd) { bd = d; bc = ci; } });
        if (asg[i] !== bc) { asg[i] = bc; changed = true; }
      });
      cent.forEach((c, ci) => {
        const m = pts.filter((_, i) => asg[i] === ci);
        if (m.length) { c.x = m.reduce((s, q) => s + q.x, 0) / m.length; c.y = m.reduce((s, q) => s + q.y, 0) / m.length; }
      });
      if (!changed) break;
    }
    return { asg, cent };
  }

  function permutations(arr) {
    if (arr.length <= 1) return [arr];
    const out = [];
    arr.forEach((x, i) => permutations(arr.slice(0, i).concat(arr.slice(i + 1))).forEach((r) => out.push([x].concat(r))));
    return out;
  }

  /**
   * @param T matriz (n+2)x(n+2) asimétrica
   * @param nodes coords nodos (para sectorizar)
   * @returns orden de paradas (índices 1..n)
   */
  function solve(T, nodes, n, opts) {
    opts = opts || {};
    if (n <= 1) return n === 1 ? [1] : [];
    const END = n + 1;
    const lat0 = nodes[0].lat * (Math.PI / 180);
    const pts = [];
    for (let i = 1; i <= n; i++) pts.push({ x: nodes[i].lng * Math.cos(lat0), y: nodes[i].lat });
    const k = n <= 12 ? 1 : Math.max(1, Math.min(8, Math.round(n / 20)));
    let seed = 0, sd = Infinity;
    for (let i = 1; i <= n; i++) if (T[0][i] < sd) { sd = T[0][i]; seed = i - 1; }
    const { asg, cent } = kmeans(pts, k, seed);
    const clusters = Array.from({ length: k }, () => []);
    asg.forEach((c, i) => clusters[c].push(i + 1));
    const live = clusters.map((m, ci) => ({ m, ci })).filter((x) => x.m.length);
    // medoide por sector
    live.forEach((c) => {
      let best = c.m[0], bd = Infinity;
      c.m.forEach((idx) => { const d = (pts[idx - 1].x - cent[c.ci].x) ** 2 + (pts[idx - 1].y - cent[c.ci].y) ** 2; if (d < bd) { bd = d; best = idx; } });
      c.rep = best;
    });
    // orden de sectores: óptimo exhaustivo (k <= 8) con T asimétrica inicio -> ... -> destino
    let bestPerm = live.map((_, i) => i), bestC = Infinity;
    permutations(live.map((_, i) => i)).forEach((perm) => {
      let c = T[0][live[perm[0]].rep];
      for (let i = 0; i < perm.length - 1; i++) c += T[live[perm[i]].rep][live[perm[i + 1]].rep];
      c += T[live[perm[perm.length - 1]].rep][END];
      if (c < bestC) { bestC = c; bestPerm = perm; }
    });
    // NN asimétrico dentro de cada sector, encadenando
    const tour = [0];
    let cur = 0;
    bestPerm.forEach((pi) => {
      const rem = new Set(live[pi].m);
      while (rem.size) {
        let bn = -1, bd = Infinity;
        rem.forEach((x) => { const d = T[cur][x]; if (d < bd || (d === bd && x < bn)) { bd = d; bn = x; } });
        tour.push(bn); rem.delete(bn); cur = bn;
      }
    });
    tour.push(END);
    // Mejora local direccional
    const deadline = Date.now() + (opts.maxMs || 2500);
    for (let pass = 0; pass < 80 && Date.now() < deadline; pass++) {
      const a = twoOpt(tour, T);
      const b = orOpt(tour, T);
      if (!a && !b) break;
    }
    return tour.slice(1, -1);
  }

  /* =====================================================
   *  AGRUPACIÓN: 1) distancia  2) misma calle en fila  3) misma persona junta
   * ===================================================== */
  const streetOf = (s) => { const k = String(s.key || '').split('|'); return k[0] + '|' + (k[1] || ''); };
  const numOf = (s) => { const m = String(s.key || '').split('|')[2]; const n = parseInt(m, 10); return isNaN(n) ? 1e6 : n; };
  const destsOf = (j, s) => { const o = new Set(); (j.paquetes || []).forEach((p) => { if (p.stopKey === s.key) { const d = norm.dest(p.dest); if (d) o.add(d); } }); return o; };
  const byNum = (a, b) => numOf(a) - numOf(b) || String(a.key).localeCompare(String(b.key));

  /**
   * Ordena por calles: el orden de calles sale del solver sobre el coste mínimo real entre calles (T),
   * dentro de cada calle los portales van seguidos por número (sentido según desde dónde se llega),
   * las paradas sin ubicar de una calle ya ubicada se meten en su fila, y una parada sin ubicar
   * cuyo destinatario coincide con otra se pone justo detrás.
   */
  function streetOrder(j, located, unlocated, T, nodes) {
    const n = located.length, END = n + 1;
    const gm = new Map();
    located.forEach((s, i) => { const k = streetOf(s); if (!gm.has(k)) gm.set(k, []); gm.get(k).push(i + 1); });
    const groups = Array.from(gm, ([k, idx]) => ({ k, idx }));
    const G = groups.length;
    const GT = Array.from({ length: G + 2 }, () => new Array(G + 2).fill(0));
    const gidx = (g) => (g === 0 ? [0] : g === G + 1 ? [END] : groups[g - 1].idx);
    for (let a = 0; a < G + 2; a++) for (let b = 0; b < G + 2; b++) {
      if (a === b) continue;
      let m = Infinity;
      gidx(a).forEach((x) => gidx(b).forEach((y) => { if (T[x][y] < m) m = T[x][y]; }));
      GT[a][b] = m;
    }
    const gnodes = [nodes[0]].concat(groups.map((g) => {
      const la = g.idx.reduce((a, i) => a + nodes[i].lat, 0) / g.idx.length, ln = g.idx.reduce((a, i) => a + nodes[i].lng, 0) / g.idx.length;
      return { lat: la, lng: ln };
    }), [nodes[END]]);
    const gorder = solve(GT, gnodes, G, { maxMs: 1500 });
    // sin ubicar: a su calle si existe
    const extra = new Map(), rest = [];
    unlocated.forEach((s) => { const k = streetOf(s); if (gm.has(k)) { if (!extra.has(k)) extra.set(k, []); extra.get(k).push(s); } else rest.push(s); });
    const seq = [];
    let prev = 0;
    gorder.forEach((gi) => {
      const g = groups[gi - 1];
      const members = g.idx.map((i) => located[i - 1]).concat(extra.get(g.k) || []).sort(byNum);
      const locIdx = (s) => located.indexOf(s) + 1;
      const first = members.find((s) => s.lat != null), last = members.slice().reverse().find((s) => s.lat != null);
      if (first && last && first !== last && T[prev][locIdx(last)] < T[prev][locIdx(first)] - 1e-6) members.reverse();
      members.forEach((s) => seq.push(s));
      const lastLoc = members.slice().reverse().find((s) => s.lat != null);
      if (lastLoc) prev = locIdx(lastLoc);
    });
    // resto sin ubicar: junto a la misma persona si la hay; si no, al final agrupado por calle
    const tail = [];
    rest.sort((a, b) => streetOf(a).localeCompare(streetOf(b)) || byNum(a, b)).forEach((s) => {
      const ds = destsOf(j, s);
      let pos = -1;
      if (ds.size) for (let i = seq.length - 1; i >= 0; i--) { const o = destsOf(j, seq[i]); if ([...ds].some((d) => o.has(d))) { pos = i; break; } }
      if (pos >= 0) seq.splice(pos + 1, 0, s); else tail.push(s);
    });
    return seq.concat(tail);
  }

  /* =====================================================
   *  PLANIFICACIÓN
   * ===================================================== */
  function getGps(timeout) {
    return new Promise((res) => {
      if (!navigator.geolocation) return res(null);
      navigator.geolocation.getCurrentPosition(
        (p) => {
          const s = { lat: p.coords.latitude, lng: p.coords.longitude, src: 'gps' };
          try { localStorage.setItem(((window.TCGO_ENV && window.TCGO_ENV.k) ? window.TCGO_ENV.k('last_gps') : 'tcgo_prod_last_gps'), JSON.stringify(s)); } catch (e) { /* noop */ }
          res(s);
        },
        () => res(null),
        { enableHighAccuracy: false, timeout: timeout || 6000, maximumAge: 120000 }
      );
    });
  }

  async function getEnd(j) {
    const t = store.tarifa(j);
    const r = t.retorno || (store.activeFlota() || {}).retorno;
    if (!r) return null;
    if (r.lat != null && r.lng != null) return { lat: r.lat, lng: r.lng };
    if (!r.texto) return null;
    const g = await TcGo.geo.geocode(r.texto, null);
    if (g && g.ok && g.lat != null) {
      r.lat = g.lat; r.lng = g.lng;
      const f = store.flota(j.flota_id);
      if (f && f.retorno) { f.retorno.lat = g.lat; f.retorno.lng = g.lng; }
      return { lat: g.lat, lng: g.lng };
    }
    return null;
  }

  function syncStops(j) {
    Model.assignKeys(j);
    j.paradas = j.paradas || [];
    const used = new Map();
    j.paquetes.forEach((p) => { if (p.stopKey && !used.has(p.stopKey)) used.set(p.stopKey, p); });
    j.paradas = j.paradas.filter((s) => used.has(s.key));
    const have = new Set(j.paradas.map((s) => s.key));
    const fresh = [];
    used.forEach((p, key) => {
      if (have.has(key)) return;
      const s = { id: util.uid(), key, addr: p._disp || p.addr, cp: p.cp, lat: null, lng: null, conf: null, doubtful: false, num: null, saca: null, order: null };
      j.paradas.push(s); fresh.push(s);
    });
    return fresh;
  }

  async function geocodeStops(j, opts) {
    const todo = j.paradas.filter((s) => s.conf !== 'manual' && (s.lat == null || s.conf === 'cp'));
    if (!todo.length) return { net: false };
    const res = await TcGo.geo.geocodeBatch(todo.map((s) => ({ id: s.id, addr: s.addr, cp: s.cp })), {
      concurrency: 4, signal: opts.signal,
      onProgress: (d, t) => opts.onProgress && opts.onProgress('geo', d, t),
    });
    let net = false;
    todo.forEach((s) => {
      const g = res.get(s.id);
      if (!g) return;
      if (g.lat != null) { s.lat = g.lat; s.lng = g.lng; }
      s.conf = g.conf; s.doubtful = !!g.doubtful;
      if (!g.ok && g.net) net = true;
    });
    return { net };
  }

  function assignSacas(j, nSacas) {
    const stops = Model.sortedStops(j).filter((s) => s.num != null);
    const total = stops.reduce((a, s) => a + Model.stopPkgCount(j, s), 0) || 1;
    let cum = 0;
    stops.forEach((s) => {
      const c = Model.stopPkgCount(j, s);
      s.saca = Math.min(nSacas, Math.floor(((cum + c / 2) / total) * nSacas) + 1);
      cum += c;
    });
  }

  function insertStops(j, news, end) {
    const list = Model.sortedStops(j).filter((s) => s.num != null && s.lat != null && !news.includes(s));
    let maxNum = Math.max(0, ...j.paradas.map((s) => s.num || 0));
    const d = (a, b) => util.haversine(a, b);
    news.slice().sort((a, b) => String(a.key).localeCompare(b.key)).forEach((s) => {
      let bp = list.length, bc = Infinity;
      const same = list.map((x, i) => (streetOf(x) === streetOf(s) ? i : -1)).filter((i) => i >= 0);
      if (same.length) {                                   // misma calle: dentro de su fila, por número
        const lo = same[0], hi = same[same.length - 1];
        const asc = numOf(list[lo]) <= numOf(list[hi]);
        bp = hi + 1;
        for (let i = lo; i <= hi; i++) if (streetOf(list[i]) === streetOf(s) && (asc ? numOf(s) < numOf(list[i]) : numOf(s) > numOf(list[i]))) { bp = i; break; }
        bc = -1;
      }
      for (let pos = 0; pos <= list.length && bc >= 0; pos++) {
        const prev = list[pos - 1], nxt = list[pos];
        let c;
        if (prev && nxt) c = d(prev, s) + d(s, nxt) - d(prev, nxt);
        else if (!prev && nxt) c = d(s, nxt);
        else if (prev && !nxt) c = d(prev, s) + (end ? d(s, end) - d(prev, end) : 0);
        else c = 0;
        if (c < bc - 1e-9) { bc = c; bp = pos; }
      }
      list.splice(bp, 0, s);
      s.num = ++maxNum;
      const nb = list[bp - 1] || list[bp + 1];
      s.saca = nb && nb.saca ? nb.saca : 1;
    });
    list.forEach((s, i) => { s.order = i; });
    let o = list.length;
    j.paradas.filter((s) => s.lat == null).forEach((s) => { if (s.num == null) s.num = ++maxNum; s.order = o++; s.saca = s.saca || (list.length ? list[list.length - 1].saca : 1); });
  }

  /**
   * Planifica la jornada.
   *  mode 'full'        -> recalcula toda la ruta (renumera; los ya escaneados pasan a "Reetiquetar" si cambian)
   *  mode 'incremental' -> geocodifica sólo lo nuevo y lo inserta SIN renumerar las paradas existentes
   */
  async function plan(j, opts) {
    opts = opts || {};
    let mode = opts.mode || 'full';
    const meta = { ok: true, mode: 'osrm', warning: null, unlocated: 0 };
    const fresh = syncStops(j);
    if (!j.paradas.some((s) => s.num != null)) mode = 'full';
    if (mode === 'full') j.paradas.forEach((s) => { s.num = null; });

    const geo = await geocodeStops(j, opts);
    const located = j.paradas.filter((s) => s.lat != null);
    const unlocated = j.paradas.filter((s) => s.lat == null);
    meta.unlocated = unlocated.length;
    const flota = store.tarifa(j);
    const nSacas = Math.max(1, +flota.num_sacas || 5);
    const end = await getEnd(j);

    if (mode === 'incremental') {
      const news = j.paradas.filter((s) => s.num == null && s.lat != null);
      insertStops(j, news, end);
      assignSacasMissing(j);
      meta.mode = (j.routeMeta && j.routeMeta.mode) || 'osrm';
      meta.warning = (j.routeMeta && j.routeMeta.warning) || null;
      j.routeMeta = Object.assign({}, j.routeMeta, meta, { at: Date.now() });
      store.save();
      return j.routeMeta;
    }

    // ---- FULL ----
    if (located.length) {
      let start = opts.start || (await getGps(opts.gpsTimeout));
      let startSrc = start ? start.src || 'gps' : null;
      if (!start) {
        try { start = JSON.parse(localStorage.getItem(((window.TCGO_ENV && window.TCGO_ENV.k) ? window.TCGO_ENV.k('last_gps') : 'tcgo_prod_last_gps'))); if (start) startSrc = 'ultimo-gps'; } catch (e) { start = null; }
      }
      if (!start) {
        start = { lat: located.reduce((a, s) => a + s.lat, 0) / located.length, lng: located.reduce((a, s) => a + s.lng, 0) / located.length };
        startSrc = 'centroide';
      }
      const nodes = [{ lat: start.lat, lng: start.lng }].concat(located.map((s) => ({ lat: s.lat, lng: s.lng })));
      const openEnd = !end;
      nodes.push(end ? { lat: end.lat, lng: end.lng } : { lat: start.lat, lng: start.lng });
      const n = located.length;
      let T;
      try {
        if (opts.noOsrm) throw new Error('forzado');
        T = await osrmMatrix(nodes, (store.state.cfg && store.state.cfg.osrm) || 'https://router.project-osrm.org',
          (d, t) => opts.onProgress && opts.onProgress('osrm', d, t));
        meta.mode = 'osrm';
      } catch (e) {
        T = haversineMatrix(nodes);
        meta.mode = 'haversine';
        meta.warning = '⚠️ Modo sin tráfico: revisa conexión';
        meta.error = String(e && e.message || e);
      }
      if (openEnd) for (let i = 0; i <= n + 1; i++) { T[i][n + 1] = 0; T[n + 1][i] = 0; }
      opts.onProgress && opts.onProgress('solve', 0, 1);
      const seq = streetOrder(j, located, unlocated, T, nodes);
      seq.forEach((s, pos) => { s.order = pos; s.num = pos + 1; });
      const order = seq.filter((s) => s.lat != null).map((s) => located.indexOf(s) + 1);
      meta.cost = Math.round(tourCost([0].concat(order, [n + 1]), T));
      meta.start = { lat: start.lat, lng: start.lng, src: startSrc };
      assignSacas(j, nSacas);
    } else {
      let o = 0;
      unlocated.forEach((s) => { s.order = o; s.num = ++o; s.saca = 1; });
    }
    if (geo.net && !meta.warning) meta.warning = '⚠️ Algunas calles no se pudieron ubicar (sin red): reintenta';
    j.routeMeta = Object.assign({}, meta, { at: Date.now() });
    store.save();
    return j.routeMeta;
  }

  function assignSacasMissing(j) {
    const list = Model.sortedStops(j);
    list.forEach((s, i) => { if (!s.saca) { const nb = list[i - 1] || list[i + 1]; s.saca = nb && nb.saca ? nb.saca : 1; } });
  }

  /** Asigna dirección a un paquete "sin dirección" y lo ubica en la ruta sin renumerar. */
  async function assignAddress(j, pkgId, text, opts) {
    const p = j.paquetes.find((x) => x.id === pkgId);
    if (!p) return null;
    const ll = TcGo.geo.parseLatLng(text);
    if (ll) { util.toast('Escribe una calle (no coordenadas) para un paquete sin dirección', 'bad'); return null; }
    p.addr = String(text).trim();
    store.save();
    return plan(j, Object.assign({}, opts, { mode: 'incremental' }));
  }

  /**
   * Corrige una parada (pin 📍?): acepta coordenadas "lat, lng" de Google Maps o una dirección nueva.
   * Mantiene número/saca/posición de la parada.
   */
  async function correctStop(j, stopKey, text, opts) {
    const s = Model.stop(j, stopKey);
    if (!s) return false;
    const ll = TcGo.geo.parseLatLng(text);
    if (ll) {
      TcGo.geo.setManual(s.addr, s.cp, ll.lat, ll.lng);
      s.lat = ll.lat; s.lng = ll.lng; s.conf = 'manual'; s.doubtful = false;
      store.save();
      return true;
    }
    const newAddr = String(text || '').trim();
    if (!newAddr) return false;
    const pa = norm.parseAddress(newAddr);
    const newKey = norm.addrKey(pa, pa.cp || s.cp);
    j.paquetes.forEach((p) => { if (p.stopKey === stopKey) p.addr = newAddr; });
    Model.assignKeys(j);
    const other = Model.stop(j, newKey);
    if (other && other !== s) {
      j.paradas = j.paradas.filter((x) => x !== s); // se fusiona con una parada existente
    } else {
      s.key = newKey; s.addr = norm.display(pa); s.cp = pa.cp || s.cp; s.lat = null; s.lng = null; s.conf = null;
      const g = await TcGo.geo.geocode(newAddr, s.cp);
      if (g && g.lat != null) { s.lat = g.lat; s.lng = g.lng; s.conf = g.conf; s.doubtful = !!g.doubtful; }
    }
    store.save();
    return true;
  }

  TcGo.route = { streetOrder, plan, assignAddress, correctStop, getGps, solve, osrmMatrix, haversineMatrix, tourCost, twoOpt, orOpt };
})();
