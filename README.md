# TcGo · Suite TC

Gestión de rutas, escaneo de sacas y liquidación de paquetería (Cainiao) — offline-first.

## Estructura
```
firebase.json            Hosting (public/), cleanUrls, caché
sql/schema.sql           Supabase: 7 tablas + índices + RLS
public/
  index.html             Escanear · Entregas/Paradas · Mapa/Ruta
  ingesta.html           Pegado OCR / .json, sin dirección, calles dudosas, cálculo de ruta
  liquidacion.html       Cortes por fechas, CSV / PDF
  tarifas.html           Flotas, tarifas, sacas, retorno, OSRM, Supabase
  js/core.js             store localStorage, facturación, UI compartida
  js/supabase-client.js  cliente + cola de sync offline
  js/geo-cache.js        normalización valenciano/castellano + Photon + caché
  js/routing-engine.js   modelo parada→entrega→paquete, OSRM asimétrico, 2-opt/Or-opt
  sw.js, manifest        PWA: abre sin cobertura
tests/                   engine.test.js · plan.test.js (node) · ui.py (playwright)
```

## Puesta en marcha
1. Supabase → SQL Editor → ejecutar `sql/schema.sql`. Authentication → activar **Allow anonymous sign-ins**.
2. `firebase login && firebase init hosting` (public = `public`, no SPA) → `firebase deploy`.
3. Abrir la app → ⚙ Tarifas → pegar Project URL y anon key (opcional; sin ellas funciona 100 % local).
4. Tarifas: importes, nº de sacas, punto de retorno (por defecto Calle Pico Calderón 1, 46017 Valencia).

## Flujo diario
Ingesta (pegar manifiesto) → *Geocodificar y calcular ruta* (usa tu GPS como origen) → Escanear sacas →
Ruta (Entregado / Incidencia / Dir. mal) → Liquidación (corte por fechas, CSV/PDF).

## Reglas clave implementadas
- Ruta 100 % matemática: OSRM Table asimétrica por bloques (≤100 coords/petición) → k-means → NN asimétrico → 2-opt + Or-opt direccionales. Si OSRM falla: aviso "Modo sin tráfico" + reintento; nunca orden alfabético.
- Sin Nominatim/Overpass en vivo. Photon con bbox del CP, caché localStorage + Supabase, 4 concurrentes, timeout 3,5 s.
- Parada física → entregas (dirección + destinatario) → paquetes. Cobro: 1.º principal, resto adicional (mismo destinatario); cada destinatario distinto paga su principal; suplemento voluminoso/pesado.
- Sin dirección: fuera de la numeración; al ubicarlos se insertan sin renumerar. "Reetiquetar" sólo si recalculas la ruta completa.
- Google Maps siempre por coordenadas.

## Notas
- El OSRM público es de uso razonable: para producción usa el tuyo (Tarifas → Servidor OSRM).
- CP desconocidos se centran con una búsqueda Photon; Sueca/Cullera/Algemesí/Valencia ciudad van precargados.
- Borrados no se propagan a Supabase (sólo upserts); vaciar una jornada es local.

## Despliegue automático
Cada commit en `main` ejecuta `.github/workflows/firebase-deploy.yml` (tests + `firebase deploy`) y publica `public/` en
<https://tcgo-epmultiservios.web.app> (sitio propio dentro del proyecto `tcfiscal-c8a78`; no toca TC Fiscal).
Único secreto: `FIREBASE_SERVICE_ACCOUNT` (JSON de la cuenta de servicio, el mismo que usa TC Fiscal).

## Ingesta universal (`public/js/ingesta-parser.js`)
Vídeo de pantalla con scroll rápido (muestreo 120 ms, filtro de nitidez Laplaciano, OCR Tesseract, dedupe por waybill),
capturas, texto, Excel/CSV (mapeo Tracking/Dirección/CP/Municipio/Destinatario/Teléfono/Peso), PDF (pdf.js) y JSON.
