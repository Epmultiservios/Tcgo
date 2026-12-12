/* TcGo · core: utilidades, store local (localStorage), facturación y UI compartida */
(function () {
  'use strict';
  const TcGo = (window.TcGo = window.TcGo || {});

  /* ---------------- util ---------------- */
  const util = (TcGo.util = {
    uid() {
      if (window.crypto && crypto.randomUUID) return crypto.randomUUID();
      return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
        const r = (Math.random() * 16) | 0;
        return (c === 'x' ? r : (r & 3) | 8).toString(16);
      });
    },
    $: (s, r = document) => r.querySelector(s),
    $$: (s, r = document) => Array.from(r.querySelectorAll(s)),
    esc(s) {
      return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    },
    eur(n) {
      return new Intl.NumberFormat('es-ES', { style: 'currency', currency: 'EUR' }).format(n || 0);
    },
    today() {
      const d = new Date();
      return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
    },
    debounce(fn, ms) {
      let t;
      return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); };
    },
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    haversine(a, b) { // metros
      const R = 6371000, rad = Math.PI / 180;
      const dLat = (b.lat - a.lat) * rad, dLng = (b.lng - a.lng) * rad;
      const s = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLng / 2) ** 2;
      return 2 * R * Math.asin(Math.min(1, Math.sqrt(s)));
    },
    vibrate(p) { try { navigator.vibrate && navigator.vibrate(p); } catch (e) { /* noop */ } },
    toast(msg, type) {
      let box = document.getElementById('toasts');
      if (!box) { box = document.createElement('div'); box.id = 'toasts'; document.body.appendChild(box); }
      const t = document.createElement('div');
      t.className = 'toast ' + (type || '');
      t.textContent = msg;
      box.appendChild(t);
      setTimeout(() => t.remove(), 3200);
    },
    download(filename, text, mime) {
      const blob = new Blob([text], { type: mime || 'text/plain;charset=utf-8' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 500);
    },
    // Teléfono -> solo dígitos con prefijo 34 (España)
    phone(raw) {
      let d = String(raw || '').replace(/[^\d+]/g, '');
      d = d.replace(/^\+/, '').replace(/^00/, '');
      if (d.length === 9) d = '34' + d;
      return d.length >= 11 ? d : '';
    },
    // Abre Google Maps SIEMPRE por coordenadas (nunca por texto de calle)
    mapsUrl(lat, lng) {
      return 'https://www.google.com/maps/search/?api=1&query=' + lat + ',' + lng;
    },
    navigate(lat, lng) {
      if (lat == null || lng == null) { util.toast('Parada sin coordenadas: corrige el pin 📍?', 'bad'); return; }
      window.open(util.mapsUrl(lat, lng), '_blank', 'noopener');
    },
    call(phone) {
      const p = util.phone(phone);
      if (!p) return util.toast('Sin teléfono válido', 'bad');
      location.href = 'tel:+' + p;
    },
    // WhatsApp Business (com.whatsapp.w4b) con respaldo a wa.me
    whatsapp(phone, text) {
      const p = util.phone(phone);
      if (!p) return util.toast('Sin teléfono válido', 'bad');
      const web = 'https://wa.me/' + p + (text ? '?text=' + encodeURIComponent(text) : '');
      if (/android/i.test(navigator.userAgent)) {
        const intent = 'intent://send?phone=' + p + (text ? '&text=' + encodeURIComponent(text) : '') +
          '#Intent;scheme=whatsapp;package=com.whatsapp.w4b;S.browser_fallback_url=' + encodeURIComponent(web) + ';end';
        location.href = intent;
      } else {
        window.open(web, '_blank', 'noopener');
      }
    },
    // Dictado por voz (Web Speech API) hacia un input
    dictate(input, btn) {
      const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
      if (!SR) return util.toast('Dictado no disponible en este navegador', 'bad');
      const rec = new SR();
      rec.lang = 'es-ES'; rec.interimResults = false; rec.maxAlternatives = 1;
      if (btn) btn.classList.add('warn');
      rec.onresult = (e) => { input.value = e.results[0][0].transcript.replace(/\.$/, ''); input.dispatchEvent(new Event('input')); };
      rec.onerror = () => util.toast('No se entendió, prueba de nuevo', 'bad');
      rec.onend = () => btn && btn.classList.remove('warn');
      try { rec.start(); } catch (e) { /* ya activo */ }
    },
  });

  /* ---------------- store ---------------- */
  const ENV = (window.TCGO_ENV || { prefix: 'tcgo_prod_', schema: 'public', k: function (n) { return 'tcgo_prod_' + n; } });
  const KEY = ENV.k('state_v1');
  const newFlota = (nombre) => ({
    id: util.uid(), nombre: nombre || 'Cainiao',
    tarifa_principal: 0, tarifa_adicional: 0, umbral_kg: 5, supl_pesado: 0, supl_extra_kg: 0, num_sacas: 5,
    retorno: { texto: 'Calle Pico Calderón 1, 46017 Valencia', lat: null, lng: null },
  });
  function fresh() {
    const f = newFlota('Cainiao');
    return { v: 1, flotas: [f], flotaActiva: f.id, jornadas: {}, jornadaActiva: null, cortes: [], cfg: { osrm: 'https://router.project-osrm.org' } };
  }

  const store = (TcGo.store = {
    state: null,
    newFlota,
    load() {
      let s = null;
      try { s = JSON.parse(localStorage.getItem(KEY)); } catch (e) { s = null; }
      this.state = s && s.v ? s : fresh();
      if (!this.state.flotas || !this.state.flotas.length) { const f = newFlota(); this.state.flotas = [f]; this.state.flotaActiva = f.id; }
      this.state.cfg = this.state.cfg || { osrm: 'https://router.project-osrm.org' };
      this.state.cortes = this.state.cortes || [];
      this.state.jornadas = this.state.jornadas || {};
      return this.state;
    },
    save() {
      try { localStorage.setItem(KEY, JSON.stringify(this.state)); }
      catch (e) { util.toast('Almacenamiento lleno: exporta y limpia jornadas antiguas', 'bad'); }
      window.dispatchEvent(new Event('tcgo:change'));
      if (TcGo.db && TcGo.db.scheduleSync) TcGo.db.scheduleSync();
    },
    flota(id) { return this.state.flotas.find((f) => f.id === id) || null; },
    activeFlota() { return this.flota(this.state.flotaActiva) || this.state.flotas[0]; },
    /** Jornada activa (se crea una vacía si no hay ninguna). */
    jornada(create = true) {
      const s = this.state;
      let j = s.jornadaActiva && s.jornadas[s.jornadaActiva];
      if (!j && create) j = this.newJornada();
      return j || null;
    },
    newJornada(flotaId) {
      const f = this.flota(flotaId) || this.activeFlota();
      const j = {
        id: util.uid(), fecha: util.today(), flota_id: f.id,
        tarifa: JSON.parse(JSON.stringify(f)), // instantánea de tarifas
        paquetes: [], paradas: [], entregas: {}, routeMeta: {},
      };
      this.state.jornadas[j.id] = j;
      this.state.jornadaActiva = j.id;
      this.save();
      return j;
    },
    /** Tarifas efectivas de una jornada (instantánea, o flota actual). */
    tarifa(j) { return (j && j.tarifa) || this.activeFlota(); },
    entrega(j, key) {
      j.entregas = j.entregas || {};
      return j.entregas[key] || (j.entregas[key] = { id: util.uid(), estado: 'pendiente', at: null });
    },
  });

  /* ---------------- facturación ---------------- */
  TcGo.billing = {
    /**
     * Regla de cobro por entrega (dirección + destinatario):
     *  - 1er paquete  -> tarifa_principal
     *  - 2º, 3º...    -> tarifa_adicional
     *  - suplemento por bulto pesado/voluminoso (marcado o peso > umbral) + opcional € por kg extra
     * Sólo cuentan las entregas en estado 'entregado'.
     */
    compute(j, tarifa, repId) {
      const t = tarifa || store.tarifa(j);
      const groups = {};
      (j.paquetes || []).forEach((p) => {
        if (!p.entregaKey) return;
        if (repId && (TcGo.model.repOf ? TcGo.model.repOf(j, p) : p.repartidor) !== repId) return;   // sólo lo de ese repartidor
        (groups[p.entregaKey] = groups[p.entregaKey] || []).push(p);
      });
      const out = [];
      Object.keys(groups).forEach((key) => {
        const e = j.entregas && j.entregas[key];
        if (!e || e.estado !== 'entregado') return;
        const pk = groups[key].slice().sort((a, b) => String(a.codigo).localeCompare(String(b.codigo)));
        let supl = 0;
        const umbral = Number(t.umbral_kg) || 5;
        pk.forEach((p) => {
          const kg = Number(p.peso_kg) || 0;
          const pesado = p.bulto === 'pesado' || kg > umbral;
          if (pesado) supl += (Number(t.supl_pesado) || 0) + Math.max(0, kg - umbral) * (Number(t.supl_extra_kg) || 0);
        });
        const principal = Number(t.tarifa_principal) || 0;
        const nAdic = pk.length - 1;
        const adicional = nAdic * (Number(t.tarifa_adicional) || 0);
        out.push({
          jornada_id: j.id, fecha: j.fecha, ruta: j.nombre || '', key, addr: pk[0].addr || '', dest: pk[0].dest || '',
          n: pk.length, nAdic, principal, adicional, suplementos: supl, total: principal + adicional + supl,
          codigos: pk.map((p) => p.codigo),
        });
      });
      const totals = out.reduce((a, r) => {
        a.entregas += 1; a.paquetes += r.n; a.adicionales += r.nAdic;
        a.principal += r.principal; a.adicional += r.adicional; a.suplementos += r.suplementos; a.total += r.total;
        return a;
      }, { entregas: 0, paquetes: 0, adicionales: 0, principal: 0, adicional: 0, suplementos: 0, total: 0 });
      return { rows: out, totals };
    },
  };

  /* ---------------- UI compartida ---------------- */
  const ICON = {
    escanear: '<svg viewBox="0 0 24 24"><path d="M4 8V5a1 1 0 0 1 1-1h3M16 4h3a1 1 0 0 1 1 1v3M20 16v3a1 1 0 0 1-1 1h-3M8 20H5a1 1 0 0 1-1-1v-3M7 12h10"/></svg>',
    ruta: '<svg viewBox="0 0 24 24"><circle cx="6" cy="18" r="2"/><circle cx="18" cy="6" r="2"/><path d="M8 18h6a3 3 0 0 0 0-6h-4a3 3 0 0 1 0-6h6"/></svg>',
    ingesta: '<svg viewBox="0 0 24 24"><path d="M12 4v10m0 0l-4-4m4 4l4-4M4 16v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2"/></svg>',
    liquidacion: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="8"/><path d="M14.5 9a3 3 0 1 0 0 6M8.5 11h5M8.5 13h5"/></svg>',
  };
  const NAV = [
    ['escanear', 'Escanear', './#escanear'],
    ['ruta', 'Ruta', './#ruta'],
    ['ingesta', 'Cargar', 'ingesta'],
    ['liquidacion', 'Liquidación', 'liquidacion'],
  ];
  TcGo.ui = {
    mount(active, subtitle) {
      const h = document.createElement('header');
      h.className = 'top';
      h.innerHTML =
        '<div class="brand"><span class="logo">TC</span><div><b>TcGo</b><small>' + util.esc(subtitle || '') + '</small></div></div>' +
        '<div class="top-r"><span id="syncpill" class="pill">…</span>' +
        '<a href="tarifas" class="icon-btn' + (active === 'tarifas' ? ' on' : '') + '" aria-label="Tarifas">⚙</a></div>';
      document.body.prepend(h);
      const n = document.createElement('nav');
      n.className = 'bnav';
      n.id = 'bnav';
      n.innerHTML = NAV.map((x) => '<a href="' + x[2] + '" data-nav="' + x[0] + '" class="' + (x[0] === active ? 'on' : '') + '">' + ICON[x[0]] + x[1] + '</a>').join('');
      document.body.appendChild(n);
      const sp = document.getElementById('syncpill');
      if (sp) { sp.style.cursor = 'pointer'; sp.onclick = async () => { const d = TcGo.db; if (!d) return; if (d.configured() && TcGo.ui.openLogin) { try { const sb = await d.client(); const r = await sb.auth.getSession(); if (!(r.data && r.data.session)) { TcGo.ui.openLogin(); return; } } catch (e) { /* noop */ } } alert('Estado de sincronización\n\n' + sp.textContent + '\n' + (d.lastError ? 'Error: ' + d.lastError : 'Sin errores') + '\nPendientes: ' + (d.pending() + d.pendingDeletes())); if (d.configured()) d.flush().then(() => this.refreshSync()); }; }
      this.refreshSync();
      setInterval(() => this.refreshSync(), 3000);
      window.addEventListener('online', () => this.refreshSync());
      window.addEventListener('offline', () => this.refreshSync());
    },
    /** Barra de ruta: elegir/crear rutas (ilimitadas), ponerles nombre y decir a qué flota pertenecen. */
    routeLabel(j) {
      const f = store.flota(j.flota_id);
      return j.fecha + ' · ' + (j.nombre || 'Ruta') + ' · ' + (f ? f.nombre : 'sin flota') + ' · ' + (j.paquetes || []).length + ' paq.';
    },
    routeBar(el, onChange) {
      const esc = util.esc, ro = !!(window.TCGO_ENV && localStorage.getItem(window.TCGO_ENV.k('rol')) === 'repartidor');
      const render = () => {
        const st = store.state, j = store.jornada();
        const js = Object.values(st.jornadas).sort((a, b) => (b.fecha + (b.created || '')).localeCompare(a.fecha + (a.created || '')));
        el.innerHTML = '<div class="row" style="gap:8px"><select id="rbJ" class="grow">' +
          js.map((x) => '<option value="' + x.id + '"' + (x.id === j.id ? ' selected' : '') + '>' + esc(this.routeLabel(x)) + '</option>').join('') + '</select>' +
          (ro ? '' : '<button class="btn sm pri" id="rbNew">+ Ruta</button><button class="btn sm" id="rbPull" title="Traer rutas del servidor">☁</button>') + '</div>' +
          (ro ? '' : '<div class="row" style="gap:8px;margin-top:8px"><label class="f grow" style="margin:0">Flota de esta ruta<select id="rbF">' +
            st.flotas.map((f) => '<option value="' + f.id + '"' + (f.id === j.flota_id ? ' selected' : '') + '>' + esc(f.nombre) + '</option>').join('') + '</select></label>' +
            '<button class="btn sm" id="rbName" style="align-self:end">✎ Nombre</button><button class="btn sm bad" id="rbDel" style="align-self:end" aria-label="Borrar ruta">🗑</button></div>');
        const $ = (q) => el.querySelector(q);
        $('#rbJ').onchange = (e) => { st.jornadaActiva = e.target.value; store.save(); render(); onChange && onChange(store.jornada()); };
        if (ro) return;
        $('#rbF').onchange = (e) => {
          const f = store.flota(e.target.value); if (!f) return;
          const cur = store.jornada(); cur.flota_id = f.id; cur.tarifa = JSON.parse(JSON.stringify(f)); st.flotaActiva = f.id;
          store.save(); render(); util.toast('Ruta asignada a la flota «' + f.nombre + '»', 'ok'); onChange && onChange(cur);
        };
        $('#rbName').onclick = () => {
          const cur = store.jornada(), n = prompt('Nombre de la ruta (ej. «Sueca mañana»)', cur.nombre || '');
          if (n === null) return; cur.nombre = n.trim().slice(0, 60); store.save(); render(); onChange && onChange(cur);
        };
        $('#rbPull').onclick = async () => {
          util.toast('Buscando rutas en el servidor…');
          try { const n = await TcGo.db.traerRutas(30); render(); onChange && onChange(store.jornada()); util.toast(n ? n + ' ruta(s) traída(s) del servidor' : 'No hay rutas nuevas en el servidor', n ? 'ok' : ''); }
          catch (e) { util.toast('No se pudo: ' + (e.message || e), 'bad'); }
        };
        $('#rbDel').onclick = () => {
          const cur = store.jornada(), n = (cur.paquetes || []).length;
          if (!confirm('¿Borrar la ruta «' + (cur.nombre || 'Ruta') + '» del ' + cur.fecha + ' con ' + n + ' paquetes?\nSe borra también del servidor y no se puede deshacer.')) return;
          if (TcGo.db && TcGo.db.borrarJornada) TcGo.db.borrarJornada(cur.id);
          delete st.jornadas[cur.id];
          const rest = Object.values(st.jornadas).sort((a, b) => b.fecha.localeCompare(a.fecha));
          st.jornadaActiva = rest.length ? rest[0].id : null;
          const nj = store.jornada(); store.save(); render(); onChange && onChange(nj); util.toast('Ruta borrada', 'ok');
        };
        $('#rbNew').onclick = () => {
          const f = store.flota(store.jornada().flota_id) || store.activeFlota();
          const n = prompt('Nombre de la nueva ruta (puedes dejarlo vacío)', ''); if (n === null) return;
          const nj = store.newJornada(f.id); nj.nombre = n.trim().slice(0, 60); nj.created = new Date().toISOString(); store.save();
          render(); onChange && onChange(nj); util.toast('Ruta nueva creada en «' + f.nombre + '»', 'ok');
        };
      };
      render(); return render;
    },
    setActive(name) {
      util.$$('#bnav a').forEach((a) => a.classList.toggle('on', a.dataset.nav === name));
    },
    refreshSync() {
      const el = document.getElementById('syncpill');
      if (!el || !TcGo.db) return;
      const s = TcGo.db.statusInfo();
      el.textContent = s.text;
      el.className = 'pill ' + (s.cls || '');
    },
  };

  /* ---------------- arranque ---------------- */
  store.load();
  if ('serviceWorker' in navigator && location.protocol.startsWith('http')) {
    window.addEventListener('load', () => navigator.serviceWorker.register('sw.js').catch(() => {}));
  }
  window.addEventListener('pageshow', (e) => { if (e.persisted) store.load(); });
})();
