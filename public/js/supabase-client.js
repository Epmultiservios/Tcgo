/* TcGo · supabase-client: conexión a Supabase + cola de sincronización offline.
 *
 * Filosofía offline-first: la app SIEMPRE lee/escribe en localStorage (TcGo.store).
 * Cada cambio se encola (localStorage 'tcgo_sync_queue', deduplicado por id) y se
 * vuelca a Supabase cuando hay red. Sin URL/KEY configuradas, la app funciona 100 % local.
 *
 * Configuración: Tarifas > "Conexión Supabase" (se guarda en localStorage 'tcgo_cfg').
 */
(function () {
  'use strict';
  const TcGo = window.TcGo;
  const util = TcGo.util;
  const ENV = (window.TCGO_ENV || { prefix: 'tcgo_prod_', schema: 'public', k: function (n) { return 'tcgo_prod_' + n; } });
  const LS_CFG = ENV.k('cfg');
  const LS_Q = ENV.k('sync_queue');
  const LS_DEL = ENV.k('del_queue');
  const LS_DELJ = ENV.k('del_jornadas');
  // Proyecto Supabase de la Suite TC (URL y clave publicable: públicas por diseño; la seguridad la dan RLS + login)
  const DEFAULT_URL = 'https://ssmwajfrhjmztimzzsiz.supabase.co';
  const DEFAULT_KEY = 'sb_publishable_32onoH9geHepFgI-4iAq7A_NZmAGjau';
  const SDK = 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/dist/umd/supabase.min.js';
  // Orden de volcado respetando claves foráneas
  const ORDER = ['tcgo_flotas', 'tcgo_jornadas', 'tcgo_paradas', 'tcgo_entregas', 'tcgo_paquetes', 'tcgo_cortes', 'tcgo_geo_cache'];
  const PK = { tcgo_geo_cache: 'key' };
  const NK = { tcgo_paradas: 'direccion_norm', tcgo_entregas: 'entrega_key', tcgo_paquetes: 'codigo' };   // claves únicas (jornada_id, …)

  const readJson = (k, d) => { try { return JSON.parse(localStorage.getItem(k)) || d; } catch (e) { return d; } };

  const db = (TcGo.db = {
    sb: null,
    ready: false,
    busy: false,
    lastError: null,
    lastOk: null,
    rol: (function () { try { return localStorage.getItem(ENV.k('rol')) || null; } catch (e) { return null; } })(),

    cfg() { const c = readJson(LS_CFG, {}); return { url: (c.url || '').trim() || DEFAULT_URL, anonKey: (c.anonKey || '').trim() || DEFAULT_KEY }; },
    setCfg(c) { localStorage.setItem(LS_CFG, JSON.stringify(c)); },
    configured() { const c = this.cfg(); return !!(c.url && c.anonKey); },

    /** Crea el cliente (SDK + esquema del entorno). La sesión es de correo y contraseña; nunca anónima. */
    async client() {
      if (this.sb) return this.sb;
      if (!window.supabase) {
        await new Promise((res, rej) => {
          const s = document.createElement('script');
          s.src = SDK; s.onload = res; s.onerror = () => rej(new Error('No se pudo cargar supabase-js'));
          document.head.appendChild(s);
        });
      }
      const c = this.cfg();
      this.sb = window.supabase.createClient(c.url, c.anonKey, { db: { schema: ENV.schema }, auth: { persistSession: true, autoRefreshToken: true, storageKey: ENV.k('sb_auth') } });
      return this.sb;
    },

    async init() {
      if (!this.configured() || !navigator.onLine) return false;
      if (this.ready) return true;
      try {
        const sb = await this.client();
        const { data } = await sb.auth.getSession();
        if (!data.session) { this.needLogin = true; this.lastError = 'Inicia sesión (correo y contraseña) en Tarifas > Conexión Supabase'; this.ready = false; return false; }
        this.needLogin = false; this.ready = true; this.lastError = null;
        return true;
      } catch (e) {
        this.lastError = e.message || String(e);
        this.ready = false;
        return false;
      }
    },

    /** Inicio de sesión con correo y contraseña (la contraseña no se guarda en TcGo; solo el token de sesión). */
    async login(email, password) {
      const sb = await this.client();
      const { error } = await sb.auth.signInWithPassword({ email: String(email || '').trim(), password: String(password || '') });
      if (error) { this.lastError = error.message; this.ready = false; return false; }
      this.needLogin = false; this.ready = true; this.lastError = null;
      return true;
    },
    /** Empresa y rol del usuario. null = el esquema aún no es multiempresa (modo propietario). */
    async membership() {
      try {
        const sb = await this.client();
        const { data, error } = await sb.from('tcgo_miembros').select('empresa_id,rol,tcgo_empresas(nombre)').limit(1);
        if (error) {
          if (/tcgo_miembros|schema cache|does not exist|PGRST20/.test(error.message || '') || error.code === 'PGRST205' || error.code === '42P01') { this.multi = false; this.rol = 'admin'; return null; }
          throw error;
        }
        this.multi = true;
        const m = (data || [])[0];
        this.rol = m ? m.rol : null;
        try { localStorage.setItem(ENV.k('rol'), this.rol || ''); } catch (e) { /* noop */ }
        this.empresa = m ? { id: m.empresa_id, nombre: m.tcgo_empresas && m.tcgo_empresas.nombre } : null;
        if (this.rol === 'repartidor') { this.ready = true; await this.pullFlotas(); await this.pullMiRuta(); }
        return this.empresa;
      } catch (e) { this.lastError = e.message || String(e); return undefined; }
    },
    async crearEmpresa(nombre) {
      const sb = await this.client();
      const { error } = await sb.rpc('tcgo_crear_empresa', { p_nombre: nombre });
      if (error) { this.lastError = error.message; return false; }
      await this.membership();
      return true;
    },
    async anadirMiembro(email, rol) {
      const sb = await this.client();
      this.lastError = '';
      const { data, error } = await sb.rpc('tcgo_anadir_miembro', { p_empresa: this.empresa && this.empresa.id, p_email: email, p_rol: rol || 'repartidor' });
      if (error) { this.lastError = error.message; return { ok: false, error: error.message }; }
      return data ? { ok: true } : { ok: false, noAccount: true };
    },
    /** Admin: crea la cuenta (correo + contraseña) y la añade a la empresa, vía función segura del servidor. */
    async crearRepartidor(email, password, rol) {
      const sb = await this.client(); this.lastError = '';
      const { data, error } = await sb.functions.invoke('tcgo-crear-repartidor', { body: { email, password, rol: rol || 'repartidor', empresa: this.empresa && this.empresa.id, schema: ENV.schema } });
      let msg = data && data.error;
      if (error && !msg) { try { const b = await error.context.json(); msg = b && b.error; } catch (e) { /* noop */ } msg = msg || error.message; }
      if (msg) { this.lastError = msg; return { ok: false, error: msg }; }
      return { ok: true, creada: !!(data && data.creada) };
    },
    /** Repartidor: usa las flotas/tarifas de su empresa (las define el admin). Las jornadas locales se reasignan a ellas. */
    async pullFlotas() {
      if (this.rol !== 'repartidor' || !(await this.init())) return false;
      const { data, error } = await this.sb.from('tcgo_flotas').select('*').order('created_at');
      if (error) { this.lastError = error.message; return false; }
      if (!data || !data.length) return false;
      const st = TcGo.store.state;
      const flotas = data.map((r) => ({
        id: r.id, nombre: r.nombre, tarifa_principal: +r.tarifa_principal || 0, tarifa_adicional: +r.tarifa_adicional || 0,
        umbral_kg: +r.umbral_kg || 5, supl_pesado: +r.supl_pesado || 0, supl_extra_kg: +r.supl_extra_kg || 0, num_sacas: +r.num_sacas || 5,
        retorno: { texto: r.retorno_texto || '', lat: r.retorno_lat, lng: r.retorno_lng },
      }));
      const ids = {}; flotas.forEach((f) => { ids[f.id] = true; });
      Object.keys(st.jornadas || {}).forEach((k) => { const j = st.jornadas[k]; if (j && !ids[j.flota_id]) j.flota_id = flotas[0].id; });
      st.flotas = flotas;
      if (!ids[st.flotaActiva]) st.flotaActiva = flotas[0].id;
      TcGo.store.save();
      return true;
    },
    async equipo() {
      if (!this.empresa) return [];
      const sb = await this.client();
      const { data, error } = await sb.rpc('tcgo_equipo', { p_empresa: this.empresa.id });
      if (error) { this.lastError = error.message; return []; }
      return data || [];
    },
    async quitarMiembro(userId) {
      const sb = await this.client();
      const { error } = await sb.from('tcgo_miembros').delete().eq('empresa_id', this.empresa.id).eq('user_id', userId);
      if (error) { this.lastError = error.message; return false; }
      return true;
    },
    async logout() { try { if (this.sb) await this.sb.auth.signOut(); } catch (e) { /* noop */ } this.ready = false; this.needLogin = true; },
    async userEmail() { try { const sb = await this.client(); const { data } = await sb.auth.getUser(); return (data && data.user && data.user.email) || ''; } catch (e) { return ''; } },

    /* ---------- cola ---------- */
    enqueue(table, rows) {
      if (!rows || !rows.length) return;
      const q = readJson(LS_Q, {});
      const pk = PK[table] || 'id';
      q[table] = q[table] || {};
      rows.forEach((r) => { q[table][r[pk]] = r; });
      try { localStorage.setItem(LS_Q, JSON.stringify(q)); } catch (e) { /* lleno: se reintentará */ }
    },
    pending() {
      const q = readJson(LS_Q, {});
      return Object.keys(q).reduce((n, t) => n + Object.keys(q[t]).length, 0);
    },

    /** Limpiar una jornada: descarta lo que estaba en cola y encola el borrado de sus paquetes/paradas/entregas en el servidor. */
    limpiarJornada(jid) {
      const q = readJson(LS_Q, {});
      ['tcgo_paradas', 'tcgo_entregas', 'tcgo_paquetes'].forEach((t) => {
        if (!q[t]) return;
        Object.keys(q[t]).forEach((id) => { if (q[t][id].jornada_id === jid) delete q[t][id]; });
        if (!Object.keys(q[t]).length) delete q[t];
      });
      try {
        localStorage.setItem(LS_Q, JSON.stringify(q));
        const d = readJson(LS_DEL, []);
        if (d.indexOf(jid) < 0) d.push(jid);
        localStorage.setItem(LS_DEL, JSON.stringify(d));
      } catch (e) { /* lleno: se reintentará */ }
      if (this.configured()) this.flush();
    },
    /** Borra una ruta entera (también en el servidor): sus filas y la propia jornada. */
    borrarJornada(jid) {
      const q = readJson(LS_Q, {});
      if (q.tcgo_jornadas) { delete q.tcgo_jornadas[jid]; if (!Object.keys(q.tcgo_jornadas).length) delete q.tcgo_jornadas; }
      try { localStorage.setItem(LS_Q, JSON.stringify(q)); const d = readJson(LS_DELJ, []); if (d.indexOf(jid) < 0) d.push(jid); localStorage.setItem(LS_DELJ, JSON.stringify(d)); } catch (e) { /* noop */ }
      this.limpiarJornada(jid);
    },
    /** Quita del servidor las filas que chocan por clave natural con las locales pero tienen otro id. */
    async reconcile(table, rows) {
      const col = NK[table], by = {};
      rows.forEach((r) => { (by[r.jornada_id] = by[r.jornada_id] || []).push(r); });
      for (const jid of Object.keys(by)) {
        const part = by[jid];
        for (let i = 0; i < part.length; i += 80) {
          const c = part.slice(i, i + 80);
          await this.sb.from(table).delete().eq('jornada_id', jid).in(col, c.map((r) => r[col])).not('id', 'in', '(' + c.map((r) => r.id).join(',') + ')');
        }
      }
    },
    pendingDeletes() { return readJson(LS_DEL, []).length; },

    /** Vuelca la cola a Supabase (idempotente: upsert por id). */
    async flush() {
      if (this.busy || !this.configured() || !navigator.onLine) return false;
      this.busy = true;
      try {
        if (!(await this.init())) return false;
        // Primero los borrados pendientes (limpiar ruta), para que no pisen lo que se suba después
        for (const jid of readJson(LS_DEL, [])) {
          for (const t of ['tcgo_paquetes', 'tcgo_entregas', 'tcgo_paradas']) {
            const { error } = await this.sb.from(t).delete().eq('jornada_id', jid);
            if (error) throw new Error(t + ': ' + error.message);
          }
          if (readJson(LS_DELJ, []).indexOf(jid) >= 0) {
            const { error } = await this.sb.from('tcgo_jornadas').delete().eq('id', jid);
            if (error) throw new Error('tcgo_jornadas: ' + error.message);
            localStorage.setItem(LS_DELJ, JSON.stringify(readJson(LS_DELJ, []).filter((x) => x !== jid)));
          }
          localStorage.setItem(LS_DEL, JSON.stringify(readJson(LS_DEL, []).filter((x) => x !== jid)));
        }
        let firstErr = null;
        for (const table of ORDER) {
          const q = readJson(LS_Q, {});
          const bag = q[table];
          if (!bag) continue;
          try {
          const pk = PK[table] || 'id';
          const rows = Object.values(bag);
          for (let i = 0; i < rows.length; i += 200) {
            const chunk = rows.slice(i, i + 200);
            let { error } = await this.sb.from(table).upsert(chunk, { onConflict: pk });
            if (error && error.code === '23505' && NK[table]) {                // otra fila con la misma clave natural pero distinto id: se retira y se reintenta
              await this.reconcile(table, chunk);
              ({ error } = await this.sb.from(table).upsert(chunk, { onConflict: pk }));
            }
            if (error) throw new Error(table + ': ' + error.message);
            // Quita de la cola sólo lo enviado si no cambió mientras tanto
            const cur = readJson(LS_Q, {});
            chunk.forEach((r) => {
              if (cur[table] && JSON.stringify(cur[table][r[pk]]) === JSON.stringify(r)) delete cur[table][r[pk]];
            });
            if (cur[table] && !Object.keys(cur[table]).length) delete cur[table];
            localStorage.setItem(LS_Q, JSON.stringify(cur));
          }
          } catch (e) { firstErr = firstErr || e; }                         // se sigue con las demás tablas; el error queda visible
        }
        if (firstErr) throw firstErr;
        this.lastError = null;
        this.lastOk = Date.now();
        return true;
      } catch (e) {
        this.lastError = e.message || String(e);
        return false;
      } finally {
        this.busy = false;
      }
    },

    /** Estado para la píldora de cabecera. */
    statusInfo() {
      const n = this.pending() + this.pendingDeletes();
      if (!this.configured()) return { text: 'Local', cls: '' };
      if (!navigator.onLine) return { text: 'Sin red · ' + n + ' pend.', cls: 'warn' };
      if (this.needLogin) return { text: '🔒 Inicia sesión · ' + n + ' pend.', cls: 'warn' };
      if (this.lastError) return { text: '⚠ Sync · ' + n, cls: 'warn' };
      if (n) return { text: '↻ ' + n + ' pend.', cls: 'warn' };
      return { text: '● Sincronizado', cls: 'ok' };
    },

    /* ---------- mapeo estado local -> filas ---------- */
    flotaRow(f) {
      return {
        id: f.id, nombre: f.nombre, tarifa_principal: +f.tarifa_principal || 0, tarifa_adicional: +f.tarifa_adicional || 0,
        umbral_kg: +f.umbral_kg || 5, supl_pesado: +f.supl_pesado || 0, supl_extra_kg: +f.supl_extra_kg || 0,
        num_sacas: +f.num_sacas || 5, retorno_texto: f.retorno && f.retorno.texto, retorno_lat: f.retorno && f.retorno.lat,
        retorno_lng: f.retorno && f.retorno.lng,
      };
    },
    rowsFromJornada(j) {
      const M = TcGo.model;
      M.assignKeys(j);
      const rows = { tcgo_jornadas: [], tcgo_paradas: [], tcgo_entregas: [], tcgo_paquetes: [] };
      const mine = j.mine && this.uid;                    // repartidor: sólo sube lo suyo y no toca la cabecera de la jornada
      if (!j.mine) rows.tcgo_jornadas.push({ id: j.id, flota_id: j.flota_id, fecha: j.fecha, tarifa: j.tarifa || {}, route_meta: Object.assign({}, j.routeMeta || {}, j.nombre ? { nombre: j.nombre } : {}) });
      const repKey = {}, repStop = {};
      (j.paquetes || []).forEach((p) => { const r = M.repOf(j, p); if (r) { if (p.entregaKey && !repKey[p.entregaKey]) repKey[p.entregaKey] = r; if (p.stopKey && !repStop[p.stopKey]) repStop[p.stopKey] = r; } });
      const stopByKey = {};
      (j.paradas || []).forEach((s) => {
        stopByKey[s.key] = s;
        if (mine && repStop[s.key] !== this.uid) return;
        rows.tcgo_paradas.push({ repartidor_id: repStop[s.key] || null,
          id: s.id, jornada_id: j.id, num: s.num, saca: s.saca, orden: s.order, direccion: s.addr, direccion_norm: s.key,
          cp: s.cp, lat: s.lat, lng: s.lng, geo_conf: s.conf,
        });
      });
      const seenE = {};
      (j.paradas || []).forEach((s) => {
        M.deliveries(j, s.key).forEach((d) => {
          seenE[d.key] = true;
          if (mine && repKey[d.key] !== this.uid) return;
          rows.tcgo_entregas.push({ repartidor_id: repKey[d.key] || null,
            id: d.ent.id, jornada_id: j.id, parada_id: s.id, entrega_key: d.key, letra: d.letter, destinatario: d.dest || null,
            telefono: d.phone || null, estado: d.ent.estado, estado_at: d.ent.at || null, nota: d.ent.nota || null,
          });
        });
      });
      (j.paquetes || []).forEach((p) => {
        const s = p.stopKey && stopByKey[p.stopKey];
        const e = p.entregaKey && j.entregas && j.entregas[p.entregaKey];
        if (mine && M.repOf(j, p) !== this.uid) return;
        rows.tcgo_paquetes.push({ repartidor_id: M.repOf(j, p) || null,
          id: p.id, jornada_id: j.id, parada_id: s ? s.id : null, entrega_id: e && seenE[p.entregaKey] ? e.id : null,
          entrega_key: p.entregaKey || null, codigo: p.codigo, cp: p.cp || null, direccion: p.addr || null,
          destinatario: p.dest || null, telefono: p.tel || null, peso_kg: p.peso_kg == null || p.peso_kg === '' ? null : +p.peso_kg,
          bulto: p.bulto === 'pesado' ? 'pesado' : 'normal', escaneado: !!p.scanned, escaneado_at: p.scannedAt || null,
          etiqueta_saca: p.labelAtScan ? p.labelAtScan.saca : null, etiqueta_parada: p.labelAtScan ? p.labelAtScan.parada : null,
        });
      });
      return rows;
    },
    corteRow(c) {
      return {
        id: c.id, flota_id: c.flota_id, desde: c.desde, hasta: c.hasta, n_entregas: c.totals.entregas, n_adicionales: c.totals.adicionales,
        total_principal: c.totals.principal, total_adicional: c.totals.adicional, total_suplementos: c.totals.suplementos,
        total: c.totals.total, detalle: c.rows,
      };
    },

    /** Encola todo lo vivo (flotas, jornada activa, cortes) y vuelca. */
    syncState() {
      const s = TcGo.store.state;
      if (!s) return;
      const admin = this.rol !== 'repartidor';
      if (admin) this.enqueue('tcgo_flotas', s.flotas.map((f) => this.flotaRow(f)));
      const j = TcGo.store.jornada(false);
      if (j) {
        const r = this.rowsFromJornada(j);
        Object.keys(r).forEach((t) => this.enqueue(t, r[t]));
      }
      if (admin) s.cortes.forEach((c) => { if (!c.synced) { this.enqueue('tcgo_cortes', [this.corteRow(c)]); c.synced = true; } });
    },
    scheduleSync: util.debounce(function () {
      if (!TcGo.db.configured()) return;
      TcGo.db.syncState();
      TcGo.db.flush();
    }, 1500),

    /* ---------- geocoding cache remota ---------- */
    async geoPull(cps) {
      if (!(await this.init())) return [];
      try {
        const { data, error } = await this.sb.from('tcgo_geo_cache').select('key,cp,lat,lng,conf,src').in('cp', cps).limit(5000);
        if (error) throw error;
        return data || [];
      } catch (e) { this.lastError = e.message; return []; }
    },
    geoPush(rows) { this.enqueue('tcgo_geo_cache', rows); if (this.configured()) this.flush(); },

    /** Trae jornadas de un rango (para liquidación multi-dispositivo) y las reconstruye en formato local. */
    async pullJornadas(desde, hasta) {
      if (!(await this.init())) throw new Error(this.lastError || 'Sin conexión con Supabase');
      const sb = this.sb;
      const J = await sb.from('tcgo_jornadas').select('*').gte('fecha', desde).lte('fecha', hasta);
      if (J.error) throw J.error;
      const ids = (J.data || []).map((x) => x.id);
      if (!ids.length) return [];
      const [P, E] = await Promise.all([
        sb.from('tcgo_paquetes').select('*').in('jornada_id', ids).limit(20000),
        sb.from('tcgo_entregas').select('*').in('jornada_id', ids).limit(20000),
      ]);
      if (P.error) throw P.error;
      if (E.error) throw E.error;
      return J.data.map((r) => {
        const j = { id: r.id, fecha: r.fecha, flota_id: r.flota_id, tarifa: r.tarifa, nombre: (r.route_meta || {}).nombre || '', paquetes: [], paradas: [], entregas: {}, remote: true };
        (E.data || []).filter((e) => e.jornada_id === r.id).forEach((e) => { j.entregas[e.entrega_key] = { id: e.id, estado: e.estado, at: e.estado_at }; });
        (P.data || []).filter((p) => p.jornada_id === r.id).forEach((p) => {
          j.paquetes.push({
            id: p.id, codigo: p.codigo, cp: p.cp, addr: p.direccion || '', dest: p.destinatario || '', tel: p.telefono || '',
            peso_kg: p.peso_kg, bulto: p.bulto, entregaKey: p.entrega_key, scanned: p.escaneado, repartidor: p.repartidor_id || null,
          });
        });
        return j;
      });
    },
  });

  /* ---------- varios dispositivos: traer al ordenador lo que subió el móvil (y al revés) ---------- */
  Object.assign(db, {
    /** Trae del servidor las rutas recientes que no están en este dispositivo (o están vacías aquí). Devuelve cuántas importó. */
    async traerRutas(dias) {
      if (!(await this.init())) return 0;
      const st = TcGo.store.state, sb = this.sb;
      const desde = new Date(Date.now() - (dias || 30) * 864e5).toISOString().slice(0, 10);
      const J = await sb.from('tcgo_jornadas').select('*').gte('fecha', desde).order('fecha', { ascending: false });
      if (J.error) { this.lastError = J.error.message; return 0; }
      const pend = readJson(LS_Q, {});
      let n = 0, best = null;
      for (const r of J.data || []) {
        const loc = st.jornadas[r.id];
        const queued = Object.keys(pend).some((t) => Object.values(pend[t] || {}).some((x) => x.jornada_id === r.id || x.id === r.id));
        if (loc && ((loc.paquetes || []).length > 0 || queued)) { if (!best && (loc.paquetes || []).length) best = loc; continue; }   // lo local manda si tiene datos
        const [P, A, E] = await Promise.all([
          sb.from('tcgo_paquetes').select('*').eq('jornada_id', r.id).limit(5000),
          sb.from('tcgo_paradas').select('*').eq('jornada_id', r.id).limit(5000),
          sb.from('tcgo_entregas').select('*').eq('jornada_id', r.id).limit(5000),
        ]);
        if (P.error || A.error || E.error) { this.lastError = (P.error || A.error || E.error).message; continue; }
        if (!(P.data || []).length) continue;
        const j = { id: r.id, fecha: r.fecha, flota_id: r.flota_id, tarifa: r.tarifa || {}, nombre: (r.route_meta || {}).nombre || '', routeMeta: r.route_meta || {}, paquetes: [], paradas: [], entregas: {} };
        P.data.forEach((p) => j.paquetes.push({
          id: p.id, codigo: p.codigo, cp: p.cp, addr: p.direccion || '', dest: p.destinatario || '', tel: p.telefono || '', peso_kg: p.peso_kg, bulto: p.bulto,
          scanned: !!p.escaneado, scannedAt: p.escaneado_at, repartidor: p.repartidor_id || null, placeholder: /^LOTE-/.test(p.codigo),
          labelAtScan: p.etiqueta_saca ? { saca: p.etiqueta_saca, parada: p.etiqueta_parada } : null,
        }));
        A.data.forEach((a) => j.paradas.push({ id: a.id, key: a.direccion_norm, num: a.num, saca: a.saca, order: a.orden, addr: a.direccion, cp: a.cp, lat: a.lat, lng: a.lng, conf: a.geo_conf, doubtful: ['manual', 'exact'].indexOf(a.geo_conf) < 0 }));
        E.data.forEach((e) => { j.entregas[e.entrega_key] = { id: e.id, estado: e.estado, at: e.estado_at, nota: e.nota }; });
        // el vacío local de ese mismo día se sustituye
        Object.keys(st.jornadas).forEach((k) => { const x = st.jornadas[k]; if (x.fecha === j.fecha && !(x.paquetes || []).length && x.id !== j.id) delete st.jornadas[k]; });
        st.jornadas[j.id] = j; n++;
        if (!best) best = j;
      }
      if (n) {
        const act = st.jornadas[st.jornadaActiva];
        if (!act || !(act.paquetes || []).length) st.jornadaActiva = (best || {}).id || st.jornadaActiva;
        TcGo.store.save();
      }
      return n;
    },
  });

  /* ---------- repartidores: tarifas propias y «mi ruta» ---------- */
  Object.assign(db, {
    async myId() {
      if (this.uid) return this.uid;
      const sb = await this.client(); const { data } = await sb.auth.getUser();
      return (this.uid = data && data.user ? data.user.id : null);
    },
    /** {user_id: {tarifa_principal,...}} de la empresa (admin: todos; repartidor: la suya). */
    async tarifasRep() {
      if (!(await this.init())) return {};
      const { data, error } = await this.sb.from('tcgo_repartidor_tarifas').select('*');
      if (error) { this.lastError = error.message; return {}; }
      const o = {}; (data || []).forEach((r) => { o[r.user_id] = r; }); return o;
    },
    async guardarTarifaRep(userId, t) {
      if (!this.empresa || !(await this.init())) return false;
      const row = { empresa_id: this.empresa.id, user_id: userId, tarifa_principal: +t.tarifa_principal || 0, tarifa_adicional: +t.tarifa_adicional || 0,
        umbral_kg: +t.umbral_kg || 5, supl_pesado: +t.supl_pesado || 0, supl_extra_kg: +t.supl_extra_kg || 0, updated_at: new Date().toISOString() };
      const { error } = await this.sb.from('tcgo_repartidor_tarifas').upsert(row, { onConflict: 'empresa_id,user_id' });
      if (error) { this.lastError = error.message; return false; }
      return true;
    },
    /** Repartidor: baja SU parte de la ruta (sacas/paquetes/paradas asignadas) y la deja como jornada local. */
    async pullMiRuta() {
      if (this.rol !== 'repartidor' || !(await this.init())) return 0;
      const me = await this.myId(); if (!me) return 0;
      const sb = this.sb, st = TcGo.store.state;
      const [P, A, E] = await Promise.all([
        sb.from('tcgo_paquetes').select('*').eq('repartidor_id', me).limit(5000),
        sb.from('tcgo_paradas').select('*').eq('repartidor_id', me).limit(5000),
        sb.from('tcgo_entregas').select('*').eq('repartidor_id', me).limit(5000),
      ]);
      if (P.error || A.error || E.error) { this.lastError = (P.error || A.error || E.error).message; return 0; }
      const ids = Array.from(new Set((P.data || []).map((x) => x.jornada_id).concat((A.data || []).map((x) => x.jornada_id))));
      if (!ids.length) return 0;
      const J = await sb.from('tcgo_jornadas').select('*').in('id', ids);
      if (J.error) { this.lastError = J.error.message; return 0; }
      let last = null;
      (J.data || []).forEach((r) => {
        let j = st.jornadas[r.id];
        if (!j) j = st.jornadas[r.id] = { id: r.id, paquetes: [], paradas: [], entregas: {}, routeMeta: {} };
        j.mine = true; j.nombre = (r.route_meta || {}).nombre || j.nombre || ''; j.fecha = r.fecha; j.flota_id = r.flota_id; j.tarifa = r.tarifa || j.tarifa; j.routeMeta = r.route_meta || j.routeMeta || {};
        const have = {}; j.paquetes.forEach((p) => { have[p.id] = p; });
        (P.data || []).filter((p) => p.jornada_id === r.id).forEach((p) => {
          const o = have[p.id] || {}; const n = {
            id: p.id, codigo: p.codigo, cp: p.cp, addr: p.direccion || '', dest: p.destinatario || '', tel: p.telefono || '', peso_kg: p.peso_kg,
            bulto: p.bulto, scanned: o.scanned || !!p.escaneado, scannedAt: o.scannedAt || p.escaneado_at, repartidor: me, entregaKey: p.entrega_key,
            labelAtScan: o.labelAtScan || (p.etiqueta_saca ? { saca: p.etiqueta_saca, parada: p.etiqueta_parada } : null), placeholder: /^LOTE-/.test(p.codigo),
          };
          if (have[p.id]) Object.assign(have[p.id], n); else j.paquetes.push(n);
        });
        const hs = {}; j.paradas.forEach((s2) => { hs[s2.id] = s2; });
        (A.data || []).filter((a) => a.jornada_id === r.id).forEach((a) => {
          const n = { id: a.id, key: a.direccion_norm, num: a.num, saca: a.saca, order: a.orden, addr: a.direccion, cp: a.cp, lat: a.lat, lng: a.lng, conf: a.geo_conf };
          if (hs[a.id]) Object.assign(hs[a.id], n); else j.paradas.push(n);
        });
        (E.data || []).filter((e) => e.jornada_id === r.id).forEach((e) => {
          const l = j.entregas[e.entrega_key];
          if (!l || (l.estado === 'pendiente' && e.estado !== 'pendiente')) j.entregas[e.entrega_key] = { id: e.id, estado: e.estado, at: e.estado_at, nota: e.nota };
        });
        if (!last || r.fecha >= last.fecha) last = j;
      });
      if (last) st.jornadaActiva = last.id;
      TcGo.store.save();
      return (P.data || []).length;
    },
  });

  // Auto: al cargar y al recuperar red
  window.addEventListener('online', () => { if (db.configured()) { db.syncState(); db.flush(); } });
  window.addEventListener('load', () => { if (db.configured()) setTimeout(() => { db.syncState(); db.flush(); }, 1200); });
  setInterval(() => { if (db.configured() && db.pending()) db.flush(); }, 30000);
})();
