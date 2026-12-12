/* TcGo · ingesta-parser: ingesta universal
 *   texto / OCR · JSON · CSV · Excel (SheetJS) · PDF (pdf.js) · capturas (OCR) · VÍDEO de pantalla con scroll rápido.
 *
 * Vídeo: cada 120 ms se vuelca el fotograma a <canvas>; se mide nitidez (varianza Laplaciana) y se descartan
 * los fotogramas borrosos por arrastre del dedo y los repetidos; los buenos se preprocesan (contraste) y
 * pasan por OCR (Tesseract.js). Todo se deduplica por waybill uniendo campos entre fotogramas.
 * Librerías pesadas (Tesseract, SheetJS, pdf.js) se cargan bajo demanda desde CDN.
 */
(function (root) {
  'use strict';
  const TcGo = (root.TcGo = root.TcGo || {});
  const CDN = {
    tesseract: 'https://cdn.jsdelivr.net/npm/tesseract.js@5/dist/tesseract.min.js',
    xlsx: 'https://cdn.jsdelivr.net/npm/xlsx@0.18.5/dist/xlsx.full.min.js',
    pdf: 'https://cdn.jsdelivr.net/npm/pdfjs-dist@3.11.174/build/pdf.min.js',
    pdfWorker: 'https://cdn.jsdelivr.net/npm/pdfjs-dist@3.11.174/build/pdf.worker.min.js',
  };
  const loaded = {};
  function loadScript(url) {
    if (loaded[url]) return loaded[url];
    return (loaded[url] = new Promise((res, rej) => {
      const s = document.createElement('script');
      s.src = url; s.onload = res; s.onerror = () => rej(new Error('No se pudo cargar ' + url));
      document.head.appendChild(s);
    }));
  }

  /* =====================================================
   *  TEXTO / OCR -> registros
   * ===================================================== */
  const STREET = /\b(c\/|c\.|cl\.?|calle|carrer|avda\.?|avenida|avinguda|av\.|plaza|pla[cç]a|pza\.?|pl\.|camino|cam[ií]|paseo|passeig|pg\.|ctra\.?|carretera|ronda|traves[ií]a|urb\.?|urbanizaci[oó]n)\b|\bs\/n\b/i;
  const NAME_KEY = /^(nombre|name|destinatario|receiver|recipient|consignee|cliente)\s*[:：-]\s*/i;
  const ADDR_KEY = /^(direcci[oó]n|address|addr|domicilio|calle)\s*[:：-]\s*/i;
  const TEL_KEY = /^(tel[eé]fono|tel\.?|phone|mobile|m[oó]vil|contacto)\s*[:：-]\s*/i;
  const WEIGHT_RE = /(?:claim\s*weight|peso(?:\s*kg)?|weight)\s*[:：-]?\s*(\d+(?:[.,]\d+)?)\s*(?:kg)?|(\d+(?:[.,]\d+)?)\s*kg\b/i;
  const TEL_RE = /(?:\+?\s?34[\s.-]?|(?<!\d))([6789]\d{2}[\s.-]?\d{3}[\s.-]?\d{3})(?!\d)/;

  function parseChunk(lines) {
    let txt = lines.join('\n');
    const m = txt.match(/\b(\d{14,22})\b/);
    if (!m) return null;
    const codigo = m[1];
    txt = txt.replace(codigo, ' ');
    let peso = null;
    const w = txt.match(WEIGHT_RE);
    if (w) { peso = parseFloat((w[1] || w[2]).replace(',', '.')); txt = txt.replace(w[0], ' '); }
    let tel = '';
    const t = txt.match(TEL_RE);
    if (t) { tel = t[1].replace(/\D/g, ''); txt = txt.replace(t[0], ' '); }
    let dest = '', addr = '';
    const segs = txt.split(/[\n|;\t]+|\s{3,}|\s[·•]\s/).map((s) => s.trim()).filter(Boolean);
    const rest = [];
    segs.forEach((s) => {
      if (NAME_KEY.test(s)) dest = s.replace(NAME_KEY, '').trim();
      else if (ADDR_KEY.test(s) && !/^calle\b/i.test(s)) addr = s.replace(ADDR_KEY, '').trim();
      else if (TEL_KEY.test(s)) { const d = s.replace(TEL_KEY, '').replace(/\D/g, ''); if (d.length >= 9) tel = d.slice(-9); }
      else rest.push(s);
    });
    rest.forEach((s) => {
      if (!addr && (STREET.test(s) || (/\d/.test(s) && /[A-Za-zÀ-ÿ]/.test(s) && s.length > 8))) {
        const mm = s.match(STREET);
        if (mm && mm.index > 2 && !dest) { dest = s.slice(0, mm.index).replace(/[,-]\s*$/, '').trim(); addr = s.slice(mm.index).trim(); }
        else addr = s;
      } else if (!dest && /^[A-Za-zÀ-ÿ'’.\- ]{3,}$/.test(s)) dest = s;
      else if (addr) addr += ', ' + s;
    });
    return { codigo, addr: addr.replace(/\s+/g, ' ').replace(/^[,\s]+|[,\s]+$/g, ''), dest: dest.replace(/\s+/g, ' '), tel, peso_kg: peso };
  }

  /* ---- Tarjetas de la app de conductor (capturas / vídeo): el código va AL FINAL de cada tarjeta ----
   *   CP, Municipio / dirección (puede partirse en 2 líneas) / etiquetas / destinatario / teléfono / waybill / botones */
  const UI_NOISE = /mark\s*fail|intento|domicil|b[uú]squeda|asignado|para\s*hacer|completado|filtrad|parcela|prioridad|hogar\s*lista|entreg\w*\s+en\s+lote|entre\w*\s*$|direcci[oó]n\s+(?:cambiada|anormal)|total de paquetes|^\W*ruta\W*$|^\d{1,2}:\d{2}\b|monday\(|^[^A-Za-zÀ-ÿ0-9]*$/i;
  const CARD_CP = /^\W{0,3}(\d{5})\s*[,.]\s*([A-Za-zÀ-ÿ'’ .-]{2,})\s*$/;
  const NAME_RE = /^[A-Za-zÀ-ÿ'’.\- ]{3,}$/;
  const cleanLine = (l) => l.replace(/^[&@©|\[\]\-—=*•]+\s*/, '').replace(/^\d{1,3}\]\s*/, '').replace(/\s+[OoQ©@=—–|]$/, '').trim();

  function parseCard(lines, cp, muni, lote) {
    const codeIdx = lote ? lines.length : lines.length - 1;      // lote: tarjeta «Entregado en lote», sin código
    const codigo = lote ? 'LOTE' : (lines[codeIdx].match(/\b(\d{14,22})\b/) || [])[1];
    if (!codigo) return null;
    const body = lines.slice(0, codeIdx).map(cleanLine).filter((l) => l && !UI_NOISE.test(l) && l.replace(/[^A-Za-zÀ-ÿ0-9]/g, '').length >= 4);
    let ti = -1, tel = '';
    body.forEach((l, i) => { const m = l.match(TEL_RE); if (m && l.replace(/\D/g, '').length <= 13 && !STREET.test(l)) { ti = i; tel = m[1].replace(/\D/g, ''); } });
    let ni = -1;
    if (ti > 0 && !STREET.test(body[ti - 1])) ni = ti - 1;
    else if (ti < 0) { for (let i = body.length - 1; i > 0; i--) if (NAME_RE.test(body[i]) && !STREET.test(body[i])) { ni = i; break; } }
    const dest = ni >= 0 ? body[ni].replace(/\s+/g, ' ').replace(/^[\d\W]{1,4}\s*(?=[A-Za-zÀ-ÿ])/, '') : '';   // quita restos del icono ("8, Julia" -> "Julia")
    const addr = body.filter((l, i) => i !== ni && i !== ti).join(' ').replace(/\s+/g, ' ').replace(/\s+[OoQEJ=]{1,2}(?:\s+[OoQEJ=a]{1,2})*$/, '').replace(/\b(Espa[ñn]a|Spain|Valencia)\s+\d$/, '$1').trim();
    return { codigo, addr, dest, tel, peso_kg: null, cp: cp || '', muni: muni || '' };
  }

  function parseCards(lines) {
    const out = []; let buf = [], cp = '', muni = '';
    lines.forEach((l) => {
      const mc = cleanLine(l).match(CARD_CP) || l.match(CARD_CP);
      if (mc) { buf = []; cp = mc[1]; muni = mc[2].trim(); return; }
      const code = l.match(/\b\d{14,22}\b/);
      if (code && !TEL_RE.test(l.replace(code[0], ''))) {
        const r = parseCard(buf.concat([l]), cp, muni);
        if (r) out.push(r);
        buf = []; cp = ''; muni = '';
      } else buf.push(l);
    });
    return out;   // lo que quede sin código pertenece a una tarjeta cortada: se leerá en otro fotograma
  }

  function fixCode(r) {
    // El CP sale de los 5 primeros dígitos del waybill: se corrige un dígito mal leído y se marca lo dudoso.
    if (r.cp && r.codigo.length === 18 && r.codigo.slice(0, 5) !== r.cp) {
      let d = 0; for (let i = 0; i < 5; i++) if (r.codigo[i] !== r.cp[i]) d++;
      if (d <= 2) r.codigo = r.cp + r.codigo.slice(5);
    }
    if (r.codigo.length !== 18) r.dudoso = true;
    return r;
  }

  function parseText(text) {
    const lines = String(text || '').replace(/\r/g, '').split('\n').map((l) => l.trim()).filter(Boolean);
    if (lines.some((l) => /mark\s*fail/i.test(l)) && lines.some((l) => CARD_CP.test(l))) {
      return merge(parseCards(lines).map(fixCode));
    }
    const chunks = [];
    let cur = null;
    lines.forEach((l) => {
      const ms = l.match(/\b\d{14,22}\b/g);
      if (ms && ms.length > 1) {
        l.split(/(?=\b\d{14,22}\b)/).forEach((part) => { if (/\b\d{14,22}\b/.test(part)) chunks.push([part.trim()]); });
        cur = null;
      } else if (ms) { cur = [l]; chunks.push(cur); }
      else if (cur) cur.push(l);
    });
    return merge(chunks.map(parseChunk).filter(Boolean));
  }

  /** Deduplica por waybill. Cada campo toma el valor MÁS REPETIDO entre fotogramas (el OCR ruidoso queda en minoría). */
  const cleanDest = (d) => String(d || '').replace(/^(?:[&@'"“]|\d|[aA])\s+/, '').replace(/\s+[0O]$/, '').replace(/\s+/g, ' ').trim();
  function vote(e, k, v) {
    if (!v) return;
    const m = e._v[k] || (e._v[k] = {});
    m[v] = (m[v] || 0) + 1;
    let best = e[k] || '', bn = m[best] || 0;
    Object.keys(m).forEach((x) => { if (m[x] > bn || (m[x] === bn && x.length > best.length)) { best = x; bn = m[x]; } });
    e[k] = best;
  }
  function merge(list, into) {
    const map = into || new Map();
    list.forEach((r) => {
      if (!r || !r.codigo) return;
      let e = map.get(r.codigo);
      if (!e) { e = Object.assign({ seen: 0 }, r, { addr: '', dest: '', tel: '' }); Object.defineProperty(e, '_v', { value: {}, enumerable: false }); map.set(r.codigo, e); }
      e.seen++;
      vote(e, 'addr', (r.addr || '').trim());
      vote(e, 'dest', cleanDest(r.dest));
      vote(e, 'tel', r.tel);
      if (!e.cp && r.cp) { e.cp = r.cp; e.muni = r.muni; }
      if (e.peso_kg == null && r.peso_kg != null) e.peso_kg = r.peso_kg;
    });
    return into ? into : Array.from(map.values());
  }

  /* =====================================================
   *  JSON
   * ===================================================== */
  function fromJson(data) {
    const arr = Array.isArray(data) ? data : data.paquetes || data.packages || data.items || data.data || data.parcels || [];
    const g = (o, keys) => { for (const k of keys) if (o[k] != null && o[k] !== '') return o[k]; return ''; };
    return merge(arr.map((o) => ({
      codigo: String(g(o, ['codigo', 'code', 'waybill', 'waybillNo', 'barcode', 'tracking', 'trackingNumber', 'mailNo', 'id'])).replace(/\D/g, ''),
      addr: String(g(o, ['addr', 'direccion', 'dirección', 'address', 'receiverAddress', 'street'])),
      dest: String(g(o, ['dest', 'destinatario', 'name', 'nombre', 'receiver', 'receiverName', 'consignee'])),
      tel: String(g(o, ['tel', 'telefono', 'phone', 'mobile', 'receiverPhone'])).replace(/\D/g, '').slice(-9),
      peso_kg: (() => { const v = g(o, ['peso_kg', 'peso', 'weight', 'claimWeight', 'claim_weight']); return v === '' ? null : parseFloat(String(v).replace(',', '.')); })(),
    })).filter((p) => p.codigo.length >= 8));
  }

  /* =====================================================
   *  TABLAS (Excel / CSV) con mapeo automático de columnas
   * ===================================================== */
  const ALIAS = {
    tracking: ['tracking', 'waybill', 'codigo', 'codigo de barras', 'barcode', 'lds', 'n envio', 'numero de envio', 'expedicion', 'mail no', 'tracking number', 'albaran'],
    addr: ['direccion', 'address', 'domicilio', 'calle', 'direccion de entrega', 'receiver address', 'dir'],
    cp: ['cp', 'codigo postal', 'postal', 'zip', 'zipcode', 'postcode', 'c p'],
    muni: ['municipio', 'poblacion', 'ciudad', 'city', 'localidad', 'provincia'],
    dest: ['destinatario', 'nombre', 'name', 'receiver', 'consignee', 'cliente', 'receiver name', 'nombre destinatario'],
    tel: ['telefono', 'tel', 'phone', 'movil', 'mobile', 'contacto', 'receiver phone', 'telf'],
    peso: ['peso', 'weight', 'kg', 'claim weight', 'peso kg', 'peso_kg'],
  };
  const nrm = (s) => String(s == null ? '' : s).normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

  function mapColumns(header) {
    const map = {};
    header.forEach((h, i) => {
      const n = nrm(h);
      if (!n) return;
      Object.keys(ALIAS).forEach((k) => { if (map[k] == null && ALIAS[k].some((a) => n === a || n.includes(a) && a.length > 3)) map[k] = i; });
    });
    return map;
  }

  function fromRows(rows) {
    rows = rows.filter((r) => Array.isArray(r) && r.some((c) => String(c == null ? '' : c).trim() !== ''));
    let hi = rows.findIndex((r) => Object.keys(mapColumns(r)).length >= 2);
    let map;
    if (hi >= 0) map = mapColumns(rows[hi]);
    else { // sin cabecera: se detecta por contenido
      hi = -1; map = {};
      const sample = rows.slice(0, 20);
      const cols = Math.max.apply(null, sample.map((r) => r.length).concat([0]));
      for (let c = 0; c < cols; c++) {
        const vals = sample.map((r) => String(r[c] == null ? '' : r[c]).trim()).filter(Boolean);
        if (!vals.length) continue;
        const frac = (re) => vals.filter((v) => re.test(v)).length / vals.length;
        if (map.tracking == null && frac(/^\d{14,22}$/) > 0.6) map.tracking = c;
        else if (map.tel == null && frac(/^(\+?34)?[6-9]\d{8}$/) > 0.6) map.tel = c;
        else if (map.addr == null && frac(STREET) > 0.4) map.addr = c;
      }
    }
    if (map.tracking == null) return [];
    const out = [];
    rows.slice(hi + 1).forEach((r) => {
      const get = (k) => (map[k] == null ? '' : String(r[map[k]] == null ? '' : r[map[k]]).trim());
      const codigo = get('tracking').replace(/\D/g, '');
      if (codigo.length < 8) return;
      let addr = get('addr');
      const cp = get('cp').replace(/\D/g, '').slice(0, 5), muni = get('muni');
      if (addr && cp && !addr.includes(cp)) addr += ', ' + cp + (muni ? ' ' + muni : '');
      else if (addr && muni && !nrm(addr).includes(nrm(muni))) addr += ', ' + muni;
      const pesoRaw = get('peso').replace(',', '.');
      out.push({ codigo, addr, dest: get('dest'), tel: get('tel').replace(/\D/g, '').slice(-9), peso_kg: pesoRaw && isFinite(parseFloat(pesoRaw)) ? parseFloat(pesoRaw) : null });
    });
    return merge(out);
  }

  function parseCsvText(text) { // CSV simple con comillas (sin dependencias; ; , o tab)
    const first = text.split('\n')[0] || '';
    const sep = [';', '\t', ','].sort((a, b) => first.split(b).length - first.split(a).length)[0];
    const rows = []; let row = [], cell = '', q = false;
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (q) { if (ch === '"' && text[i + 1] === '"') { cell += '"'; i++; } else if (ch === '"') q = false; else cell += ch; }
      else if (ch === '"') q = true;
      else if (ch === sep) { row.push(cell); cell = ''; }
      else if (ch === '\n') { row.push(cell.replace(/\r$/, '')); rows.push(row); row = []; cell = ''; }
      else cell += ch;
    }
    row.push(cell); rows.push(row);
    return rows;
  }

  async function fromSpreadsheet(file) {
    if (!root.XLSX) await loadScript(CDN.xlsx);
    const wb = root.XLSX.read(await file.arrayBuffer(), { type: 'array' });
    let all = [];
    wb.SheetNames.forEach((n) => { all = all.concat(fromRows(root.XLSX.utils.sheet_to_json(wb.Sheets[n], { header: 1, raw: false, defval: '' }))); });
    return merge(all);
  }

  /* =====================================================
   *  OCR (Tesseract.js) + preprocesado
   * ===================================================== */
  // Pool de workers: varios fotogramas se leen a la vez. Idiomas: castellano + valenciano/catalán (en pruebas con el vídeo
  // real lee igual que castellano+inglés; el inglés no hace falta porque los códigos y teléfonos son dígitos).
  let pool = null;
  const poolSize = () => Math.max(1, Math.min(3, ((root.navigator && root.navigator.hardwareConcurrency) || 2) - 1));
  async function getPool() {
    if (pool) return pool;
    if (!root.Tesseract) await loadScript(CDN.tesseract);
    const n = poolSize();
    const ws = await Promise.all(Array.from({ length: n }, () => root.Tesseract.createWorker(['spa', 'cat'])));
    pool = { ws, free: ws.slice(), waiters: [], size: n };
    return pool;
  }
  async function acquire() {
    const p = await getPool();
    if (p.free.length) return p.free.pop();
    return new Promise((res) => p.waiters.push(res));
  }
  function release(w) { const p = pool; if (!p) return; const next = p.waiters.shift(); if (next) next(w); else p.free.push(w); }
  async function closeOcr() {
    if (!pool) return;
    const p = pool; pool = null;
    await Promise.all(p.ws.map((w) => w.terminate().catch(() => {})));
  }

  /** Escala de grises + estiramiento de contraste (percentiles 1–99 %). */
  function preprocess(canvas) {
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    const img = ctx.getImageData(0, 0, canvas.width, canvas.height), d = img.data;
    const hist = new Uint32Array(256);
    for (let i = 0; i < d.length; i += 4) { const g = (d[i] * 0.299 + d[i + 1] * 0.587 + d[i + 2] * 0.114) | 0; d[i] = g; hist[g]++; }
    const n = canvas.width * canvas.height;
    let lo = 0, hi = 255, a = 0;
    for (let v = 0; v < 256; v++) { a += hist[v]; if (a >= n * 0.01) { lo = v; break; } }
    a = 0;
    for (let v = 255; v >= 0; v--) { a += hist[v]; if (a >= n * 0.01) { hi = v; break; } }
    const span = Math.max(1, hi - lo);
    for (let i = 0; i < d.length; i += 4) { const g = Math.max(0, Math.min(255, ((d[i] - lo) * 255) / span)); d[i] = d[i + 1] = d[i + 2] = g; }
    ctx.putImageData(img, 0, 0);
    return canvas;
  }

  async function ocrCanvas(canvas) {
    const w = await acquire();
    try {
      const r = await w.recognize(preprocess(canvas));
      return r.data.text || '';
    } finally { release(w); }
  }

  /* =====================================================
   *  NITIDEZ (anti-blur) Y FIRMA DE FOTOGRAMA
   * ===================================================== */
  /** Varianza del Laplaciano sobre gris w×h. Alta = nítido; baja = borroso por arrastre. */
  function laplacianVariance(gray, w, h) {
    let sum = 0, sum2 = 0, n = 0;
    for (let y = 1; y < h - 1; y++) {
      for (let x = 1; x < w - 1; x++) {
        const i = y * w + x;
        const l = 4 * gray[i] - gray[i - 1] - gray[i + 1] - gray[i - w] - gray[i + w];
        sum += l; sum2 += l * l; n++;
      }
    }
    if (!n) return 0;
    const mean = sum / n;
    return sum2 / n - mean * mean;
  }
  function grayOf(ctx, w, h) {
    const d = ctx.getImageData(0, 0, w, h).data, g = new Float32Array(w * h);
    for (let i = 0, p = 0; i < d.length; i += 4, p++) g[p] = d[i] * 0.299 + d[i + 1] * 0.587 + d[i + 2] * 0.114;
    return g;
  }
  function signature(gray, w, h, S) { // S×S medias
    S = S || 24;
    const sig = new Float32Array(S * S), cnt = new Uint32Array(S * S);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const k = ((y * S / h) | 0) * S + ((x * S / w) | 0); sig[k] += gray[y * w + x]; cnt[k]++; }
    for (let k = 0; k < sig.length; k++) sig[k] /= cnt[k] || 1;
    return sig;
  }
  function sigDiff(a, b) { if (!a || !b) return 1e9; let s = 0; for (let i = 0; i < a.length; i++) s += Math.abs(a[i] - b[i]); return s / a.length; }
  const median = (arr) => { if (!arr.length) return 0; const s = arr.slice().sort((x, y) => x - y); return s[s.length >> 1]; };

  /**
   * Decide si un fotograma merece OCR. Umbral adaptativo: 55 % de la mediana de nitidez vista hasta ahora
   * (mínimo absoluto 15) y que difiera del último fotograma procesado.
   */
  function shouldProcess(state, sharp, sig) {
    state.sharps.push(sharp);
    const thr = Math.max(15, state.sharps.length >= 8 ? 0.55 * median(state.sharps) : 15);
    if (sharp < thr) return { ok: false, why: 'borroso' };
    if (state.lastSig && sigDiff(state.lastSig, sig) < 2.5) return { ok: false, why: 'repetido' };
    state.lastSig = sig;
    return { ok: true };
  }

  /* =====================================================
   *  VÍDEO DE PANTALLA (scroll rápido)
   * ===================================================== */
  const once = (el, ev, ms) => new Promise((res, rej) => {
    const t = setTimeout(() => { el.removeEventListener(ev, h); rej(new Error('timeout ' + ev)); }, ms || 8000);
    const h = () => { clearTimeout(t); res(); };
    el.addEventListener(ev, h, { once: true });
  });

  /** Salta a t y espera 'seeked' (el listener va ANTES de asignar currentTime). */
  function seekTo(v, t, ms) {
    return new Promise((res, rej) => {
      if (Math.abs(v.currentTime - t) < 0.001 && v.readyState >= 2) return res();
      const to = setTimeout(() => { v.removeEventListener('seeked', h); rej(new Error('seek timeout')); }, ms || 6000);
      const h = () => { clearTimeout(to); res(); };
      v.addEventListener('seeked', h, { once: true });
      v.currentTime = t;
    });
  }

  /* ---- Cobertura por desplazamiento: se lee un fotograma cada vez que la lista se ha movido ~30 % de su altura ---- */
  const BAND0 = 0.16, BAND1 = 0.86;      // zona de la lista (sin cabecera ni barra inferior fijas)
  const COVER = 0.3;                       // fracción de la zona que debe desplazarse entre dos lecturas (solape ~70 %)

  /** Reduce a ~160 px de ancho la zona de la lista (gris, media por bloques). */
  function bandOf(gray, w, h) {
    const k = Math.max(1, Math.round(w / 160)), bw = Math.floor(w / k), y0 = Math.floor(h * BAND0), y1 = Math.floor(h * BAND1);
    const bh = Math.floor((y1 - y0) / k), out = new Float32Array(bw * bh), n = k * k;
    for (let y = 0; y < bh; y++) for (let x = 0; x < bw; x++) {
      let a = 0; for (let j = 0; j < k; j++) { const o = (y0 + y * k + j) * w + x * k; for (let i = 0; i < k; i++) a += gray[o + i]; }
      out[y * bw + x] = a / n;
    }
    return { d: out, w: bw, h: bh };
  }
  /** Desplazamiento vertical d (filas) tal que cur[y] ≈ prev[y+d] (d>0: la lista sube). ok=false si no hay coincidencia fiable (cambio de pantalla). */
  function vshift(prev, cur, maxFrac) {
    const w = prev.w, h = prev.h, maxS = Math.floor(h * (maxFrac || 0.7));
    let best = 1e18, bd = 0, sum = 0, cnt = 0;
    for (let d = -maxS; d <= maxS; d++) {
      const y0 = Math.max(0, -d), y1 = Math.min(h, h - d), rows = y1 - y0;
      if (rows < h * 0.25) continue;
      let e = 0, c = 0;
      for (let y = y0; y < y1; y += 2) { const a = y * w, b = (y + d) * w; for (let x = 0; x < w; x += 2) { e += Math.abs(cur.d[a + x] - prev.d[b + x]); c++; } }
      e /= c; sum += e; cnt++;
      if (e < best) { best = e; bd = d; }
    }
    const mean = cnt ? sum / cnt : 0;
    return { d: bd, err: best, ok: best < 0.6 * mean && best < 40 };
  }

  /** Tarjetas «Entregado en lote» de una lectura OCR: [{dest, tel, addr, cp, muni, n}] (n = «Total de paquetes N»). */
  function parseLotes(text) {
    const L = String(text || '').split('\n').map((x) => x.trim()).filter(Boolean), out = [];
    L.forEach((l, i) => {
      const m = /Total\s+de\s+paquetes\s*(\d{1,3})/i.exec(l);
      if (!m) return;
      let s = i - 1, cp = '', muni = '';
      for (; s >= 0 && i - s <= 12; s--) { const mc = cleanLine(L[s]).match(CARD_CP) || L[s].match(CARD_CP); if (mc) { cp = mc[1]; muni = mc[2].trim(); break; } }
      if (!cp) return;                                   // tarjeta cortada: se leerá en otro fotograma
      const r = parseCard(L.slice(s + 1, i), cp, muni, true);
      if (r && (r.tel || r.dest)) out.push({
        dest: r.dest.replace(/\s+[\dOo]$/, '').trim(),
        tel: r.tel, cp, muni, n: +m[1],
        addr: r.addr.replace(/\s+\d\s+[A-Za-z]{1,2}$/, '').replace(/\s+[\dOo]$/, '').replace(/[^\wÀ-ÿ)\].]+$/, '').trim(),
      });
    });
    return out;
  }
  /** Une lecturas de lotes de varios fotogramas (clave: teléfono; campos por mayoría). */
  function mergeLotes(list, map) {
    list.forEach((x) => {
      const k = x.tel || ('d:' + String(x.dest).toLowerCase());
      const e = map.get(k) || { tel: x.tel, n: 0, v: { dest: {}, addr: {}, cp: {}, muni: {} } };
      e.n = Math.max(e.n, x.n);
      ['dest', 'addr', 'cp', 'muni'].forEach((f) => { if (x[f]) e.v[f][x[f]] = (e.v[f][x[f]] || 0) + 1; });
      map.set(k, e);
    });
    return map;
  }
  const lotesList = (map) => Array.from(map.values()).map((e) => {
    const pick = (o) => Object.entries(o).sort((a, b) => b[1] - a[1] || b[0].length - a[0].length)[0];
    const g = (f) => (pick(e.v[f]) || [''])[0];
    return { id: 'l' + (e.tel || g('dest')).replace(/\W/g, '').slice(-9), tel: e.tel || '', dest: g('dest'), addr: g('addr'), cp: g('cp'), muni: g('muni'), n: e.n };
  });

  /** Contadores que muestra la app de Cainiao ("Para hacer 147", "Fallar 111", "Mark Fail 111"): total esperado. */
  const COUNT_RE = /(para\s*hacer|fallar|mark\s*fail|pendientes?)\s*[:·]?\s*(\d{1,4})(?!\d)/gi;
  function scanCounts(text, acc) {
    let m; COUNT_RE.lastIndex = 0;
    while ((m = COUNT_RE.exec(text || ''))) {
      const k = m[1].toLowerCase().replace(/\s+/g, ''), v = +m[2];
      if (v > 0) { acc[k] = acc[k] || {}; acc[k][v] = (acc[k][v] || 0) + 1; }
    }
    return acc;
  }
  /** Tarjetas «Entregado en lote»: muestran «Total de paquetes N» y NO enseñan los códigos de sus paquetes. Se cuentan por teléfono. */
  function scanLotes(text, acc) {
    const L = String(text || '').split('\n').map((l) => l.trim()).filter(Boolean);
    L.forEach((l, i) => {
      const m = /Total\s+de\s+paquetes\s*(\d{1,3})/i.exec(l);
      if (!m) return;
      for (let k = Math.max(0, i - 3); k < i; k++) {
        const t = new RegExp(TEL_RE.source).exec(L[k]);
        if (t) { const ph = t[1].replace(/\D/g, ''); acc[ph] = Math.max(acc[ph] || 0, +m[1]); break; }
      }
    });
    return acc;
  }
  const lotesTotal = (acc) => ({ tarjetas: Object.keys(acc).length, paquetes: Object.values(acc).reduce((a, b) => a + b, 0) });

  /** Valor más repetido de cada contador (descarta lecturas sueltas erróneas) y mayor de ellos. */
  function expectedFrom(acc) {
    let best = null;
    Object.keys(acc).forEach((k) => {
      const e = Object.entries(acc[k]).sort((a, b) => b[1] - a[1])[0];
      if (e && e[1] >= 2 && (best == null || +e[0] > best)) best = +e[0];
    });
    return best;
  }

  async function fromVideo(file, o) {
    o = o || {};
    const step = (o.intervalMs || 100) / 1000;
    const url = URL.createObjectURL(file);
    const v = document.createElement('video');
    v.muted = true; v.playsInline = true; v.preload = 'auto'; v.src = url;
    const found = new Map();
    const pending = new Set();
    const counts = {}, lotes = {}, lotesMap = new Map();
    const stats = { frames: 0, blurry: 0, repeated: 0, ocr: 0, expected: null, lotes: null };
    try {
      await once(v, 'loadedmetadata', 15000);
      if (!isFinite(v.duration) || !v.videoWidth) throw new Error('Vídeo no legible');
      const W = Math.min(v.videoWidth, 810), H = Math.round((v.videoHeight * W) / v.videoWidth);   // 810 px de ancho basta y acelera el OCR
      await getPool();
      const sw = 480, sh = Math.max(1, Math.round((H * sw) / W));
      const small = document.createElement('canvas'); small.width = sw; small.height = sh;
      const sctx = small.getContext('2d', { willReadFrequently: true });
      const sharps = [];
      let prevBand = null, acc = Infinity;       // acc: desplazamiento acumulado (fracción de la lista) desde la última lectura
      const total = Math.floor(v.duration / step) + 1;
      for (let i = 0; i < total; i++) {
        if (o.signal && o.signal.aborted) break;
        const t = Math.min(v.duration, i * step);
        try { await seekTo(v, t, 6000); } catch (e) { if (o.onProgress) o.onProgress(i + 1, total, Object.assign({ found: found.size }, stats)); continue; }
        stats.frames++;
        sctx.drawImage(v, 0, 0, sw, sh);
        const gray = grayOf(sctx, sw, sh);
        const sharp = laplacianVariance(gray, sw, sh);
        sharps.push(sharp);
        const band = bandOf(gray, sw, sh);
        if (!prevBand) acc = Infinity;
        else { const vs = vshift(prevBand, band); acc += vs.ok ? Math.abs(vs.d) / band.h : 1; }
        prevBand = band;
        const thr = Math.max(15, sharps.length >= 8 ? 0.55 * median(sharps) : 15);
        if (acc < COVER) stats.repeated++;                                   // la lista casi no se ha movido: nada nuevo que leer
        else if (sharp < thr && acc < 0.8) stats.blurry++;                   // borroso por arrastre: se espera al siguiente fotograma nítido
        else {
          const full = document.createElement('canvas'); full.width = W; full.height = H;
          full.getContext('2d', { willReadFrequently: true }).drawImage(v, 0, 0, W, H);
          acc = 0;
          const job = ocrCanvas(full).then((text) => { stats.ocr++; scanCounts(text, counts); scanLotes(text, lotes); mergeLotes(parseLotes(text), lotesMap); merge(parseText(text), found); }).catch(() => {}).then(() => { pending.delete(job); });
          pending.add(job);
          if (pending.size >= pool.size + 1) await Promise.race(pending);   // mientras se leen unos fotogramas, se sigue avanzando en el vídeo
        }
        if (o.onProgress) o.onProgress(i + 1, total, Object.assign({ found: found.size }, stats));
        if (i % 20 === 0) await new Promise((r) => setTimeout(r, 0));
      }
    } finally { URL.revokeObjectURL(url); }
    await Promise.all(Array.from(pending));
    stats.expected = expectedFrom(counts);
    stats.lotes = lotesTotal(lotes);
    const lotesOut = lotesList(lotesMap);
    return { list: Array.from(found.values()), stats, lotes: lotesOut };
  }

  /* =====================================================
   *  CAPTURAS (imágenes) y PDF
   * ===================================================== */
  async function fromImage(file) {
    const bmp = await createImageBitmap(file);
    const k = Math.min(1, 2200 / Math.max(bmp.width, bmp.height));
    const c = document.createElement('canvas'); c.width = Math.round(bmp.width * k); c.height = Math.round(bmp.height * k);
    c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
    return parseText(await ocrCanvas(c));
  }

  async function fromPdf(file, onProgress) {
    if (!root.pdfjsLib) await loadScript(CDN.pdf);
    root.pdfjsLib.GlobalWorkerOptions.workerSrc = CDN.pdfWorker;
    const pdf = await root.pdfjsLib.getDocument({ data: await file.arrayBuffer() }).promise;
    const found = new Map();
    for (let p = 1; p <= pdf.numPages; p++) {
      const page = await pdf.getPage(p);
      const tc = await page.getTextContent();
      // agrupa por línea (coordenada y)
      const rows = new Map();
      tc.items.forEach((it) => { const y = Math.round(it.transform[5] / 3); (rows.get(y) || rows.set(y, []).get(y)).push(it); });
      const text = Array.from(rows.keys()).sort((a, b) => b - a).map((y) => rows.get(y).sort((a, b) => a.transform[4] - b.transform[4]).map((i) => i.str).join('  ')).join('\n');
      let list = parseText(text);
      if (!list.length && text.replace(/\s/g, '').length < 20) { // PDF escaneado -> OCR de la página
        const vp = page.getViewport({ scale: 2 });
        const c = document.createElement('canvas'); c.width = vp.width; c.height = vp.height;
        await page.render({ canvasContext: c.getContext('2d'), viewport: vp }).promise;
        list = parseText(await ocrCanvas(c));
      }
      merge(list, found);
      if (onProgress) onProgress(p, pdf.numPages);
    }
    return Array.from(found.values());
  }

  /* =====================================================
   *  DESPACHO POR TIPO
   * ===================================================== */
  /**
   * @param files FileList|File[]  @param o {onStatus(msg), onProgress(pct), signal}
   * @returns {list, stats}
   */
  async function fromFiles(files, o) {
    o = o || {};
    const found = new Map();
    const arr = Array.from(files);
    const report = { files: arr.length, errors: [], video: null, lotes: [] };
    for (let fi = 0; fi < arr.length; fi++) {
      const f = arr[fi], name = f.name.toLowerCase(), tag = '(' + (fi + 1) + '/' + arr.length + ') ' + f.name;
      try {
        let list = [];
        if (/\.(mp4|mov|webm|m4v)$/.test(name) || /^video\//.test(f.type)) {
          const r = await fromVideo(f, {
            signal: o.signal,
            onProgress: (d, t, s) => { o.onStatus && o.onStatus(tag + ' · fotograma ' + d + '/' + t + ' · OCR ' + s.ocr + ' · borrosos ' + s.blurry + ' · ' + s.found + ' paquetes'); o.onProgress && o.onProgress((fi + d / t) / arr.length); },
          });
          list = r.list; report.video = r.stats; r.lotes.forEach((x) => report.lotes.push(x));
        } else if (/\.(xlsx|xls|xlsm|ods)$/.test(name)) { o.onStatus && o.onStatus(tag + ' · leyendo hoja…'); list = await fromSpreadsheet(f); }
        else if (/\.csv$|\.tsv$/.test(name)) { list = fromRows(parseCsvText(await f.text())); }
        else if (/\.pdf$/.test(name) || f.type === 'application/pdf') { list = await fromPdf(f, (p, n) => o.onStatus && o.onStatus(tag + ' · página ' + p + '/' + n)); }
        else if (/\.json$/.test(name)) { list = fromJson(JSON.parse(await f.text())); }
        else if (/^image\//.test(f.type) || /\.(png|jpe?g|webp|heic)$/.test(name)) { o.onStatus && o.onStatus(tag + ' · OCR…'); list = await fromImage(f); }
        else if (/\.(txt|md|log)$/.test(name) || /^text\//.test(f.type)) { list = parseText(await f.text()); }
        else report.errors.push(f.name + ': formato no soportado');
        merge(list, found);
      } catch (e) { report.errors.push(f.name + ': ' + (e.message || e)); }
      if (o.onProgress) o.onProgress((fi + 1) / arr.length);
    }
    if (arr.some((f) => /^(image|video)\//.test(f.type))) await closeOcr();
    return { list: Array.from(found.values()), report };
  }

  TcGo.ingesta = {
    parseText, fromJson, fromRows, fromFiles, fromVideo, fromImage, fromPdf, fromSpreadsheet, parseCsvText, mapColumns, merge,
    parseLotes, mergeLotes, lotesList, scanCounts, scanLotes, lotesTotal, expectedFrom, bandOf, vshift, laplacianVariance, signature, sigDiff, shouldProcess, preprocess,
  };
})(typeof window !== 'undefined' ? window : globalThis);
