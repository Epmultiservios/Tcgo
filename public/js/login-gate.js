/* TcGo · login-gate: pantalla de entrada (correo + contraseña de Supabase), como en TC Fiscal.
 * - Sólo aparece si hay red y no hay sesión. Offline-first: sin red nunca bloquea.
 * - "Seguir sin sincronizar" la oculta hasta cerrar la pestaña (la app funciona 100 % local).
 * - La contraseña no se guarda: sólo el token de sesión de Supabase, que el navegador recuerda.
 */
(function () {
  'use strict';
  const TcGo = window.TcGo;
  if (!TcGo || !TcGo.db) return;
  const db = TcGo.db;
  const SKIP = 'tcgo_login_skip';
  let el = null;

  function build() {
    el = document.createElement('div');
    el.id = 'loginGate';
    el.setAttribute('style', 'position:fixed;inset:0;z-index:9999;background:rgba(15,23,42,.55);display:flex;align-items:center;justify-content:center;padding:16px');
    el.innerHTML =
      '<form id="lgForm" autocomplete="on" style="background:#fff;border-radius:16px;padding:22px;width:100%;max-width:360px;box-shadow:0 20px 50px rgba(0,0,0,.3);display:flex;flex-direction:column;gap:10px">' +
      '<div style="display:flex;align-items:center;gap:10px"><div style="width:38px;height:38px;border-radius:10px;background:#635bff;color:#fff;font-weight:700;display:flex;align-items:center;justify-content:center">Go</div>' +
      '<div><div style="font-weight:700;font-size:1.1rem">TcGo</div><div style="font-size:.8rem;color:#64748b">Inicia sesión para sincronizar</div></div></div>' +
      '<input id="lgEmail" type="email" name="email" autocomplete="username" placeholder="Correo" required style="padding:12px;border:1px solid #e5e7eb;border-radius:10px;font-size:1rem">' +
      '<input id="lgPass" type="password" name="password" autocomplete="current-password" placeholder="Contraseña" required style="padding:12px;border:1px solid #e5e7eb;border-radius:10px;font-size:1rem">' +
      '<div id="lgMsg" style="color:#b91c1c;font-size:.85rem;min-height:1.1em"></div>' +
      '<button id="lgGo" type="submit" style="padding:13px;border:0;border-radius:10px;background:#635bff;color:#fff;font-weight:700;font-size:1rem">Entrar</button>' +
      '<button id="lgSkip" type="button" style="padding:10px;border:0;background:none;color:#64748b;font-size:.9rem">Seguir sin sincronizar</button>' +
      '</form>';
    document.body.appendChild(el);
    el.querySelector('#lgSkip').onclick = function () { try { sessionStorage.setItem(SKIP, '1'); } catch (e) { /* noop */ } hide(); };
    el.querySelector('#lgForm').onsubmit = async function (ev) {
      ev.preventDefault();
      const b = el.querySelector('#lgGo'), m = el.querySelector('#lgMsg'), p = el.querySelector('#lgPass');
      b.disabled = true; b.textContent = 'Entrando…'; m.textContent = '';
      const ok = await db.login(el.querySelector('#lgEmail').value, p.value);
      p.value = '';
      b.disabled = false; b.textContent = 'Entrar';
      if (!ok) { m.textContent = db.lastError || 'No se pudo iniciar sesión'; return; }
      await afterLogin();
    };
  }
  /** Tras iniciar sesión: si el usuario no pertenece a ninguna empresa, pide el nombre y la crea. */
  async function afterLogin() {
    const emp = await db.membership();
    if (emp === null && db.multi) { askCompany(); return; }
    done();
  }
  function done() {
    hide();
    try { db.syncState(); db.flush(); } catch (e) { /* noop */ }
    window.dispatchEvent(new Event('tcgo-login'));
  }
  function askCompany() {
    const f = el.querySelector('#lgForm');
    f.innerHTML =
      '<div style="font-weight:700;font-size:1.1rem">Tu empresa</div>' +
      '<div style="font-size:.85rem;color:#64748b">Crea tu empresa de reparto. Después podrás añadir repartidores por correo (deben tener cuenta). Si te invita otra empresa, pídele que te añada y vuelve a entrar.</div>' +
      '<input id="lgEmp" placeholder="Nombre de la empresa" required minlength="2" maxlength="80" style="padding:12px;border:1px solid #e5e7eb;border-radius:10px;font-size:1rem">' +
      '<div id="lgMsg" style="color:#b91c1c;font-size:.85rem;min-height:1.1em"></div>' +
      '<button id="lgGo" type="submit" style="padding:13px;border:0;border-radius:10px;background:#635bff;color:#fff;font-weight:700;font-size:1rem">Crear empresa</button>' +
      '<button id="lgSkip2" type="button" style="padding:10px;border:0;background:none;color:#64748b;font-size:.9rem">Ahora no</button>';
    f.querySelector('#lgSkip2').onclick = function () { try { sessionStorage.setItem(SKIP, '1'); } catch (e) { /* noop */ } hide(); };
    f.onsubmit = async function (ev) {
      ev.preventDefault();
      const b = f.querySelector('#lgGo'); b.disabled = true;
      const ok = await db.crearEmpresa(f.querySelector('#lgEmp').value);
      b.disabled = false;
      if (!ok) { f.querySelector('#lgMsg').textContent = db.lastError || 'No se pudo crear la empresa'; return; }
      done();
    };
  }
  function hide() { if (el) { el.remove(); el = null; } }

  async function check() {
    try {
      if (el || !db.configured() || !navigator.onLine) return;
      if (sessionStorage.getItem(SKIP)) return;
      const sb = await db.client();
      const { data } = await sb.auth.getSession();
      if (data && data.session) { db.needLogin = false; const emp = await db.membership(); if (emp === null && db.multi && document.body && !sessionStorage.getItem(SKIP)) { build(); askCompany(); } return; }
      db.needLogin = true;
      if (document.body) build();
    } catch (e) { /* sin SDK/red: no bloquear */ }
  }

  /** Abrir la pantalla de entrada a mano (p. ej. al tocar el aviso «Inicia sesión»). */
  TcGo.ui = TcGo.ui || {};
  TcGo.ui.openLogin = function () { try { sessionStorage.removeItem(SKIP); } catch (e) { /* noop */ } if (!el && document.body) build(); };
  window.addEventListener('load', function () { setTimeout(check, 600); });
  window.addEventListener('online', function () { setTimeout(check, 600); });
})();
