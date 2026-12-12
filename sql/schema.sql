-- TcGo: ejecutar ENTERO de una vez en Supabase > SQL Editor (idempotente; ya aplicado por el conector). La app inicia sesión con correo y contraseña (Authentication > Users); NO requiere inicio anónimo.
-- ============================================================
-- TcGo (Suite TC) · Esquema Supabase / PostgreSQL
-- Ejecutar en: Supabase > SQL Editor.
-- Requisito: un usuario con correo y contraseña en Authentication > Users.
-- (la app entra con correo y contraseña; auth.uid() es el propietario de cada fila).
-- ============================================================

create extension if not exists pgcrypto;

-- Trigger genérico updated_at
create or replace function tcgo_touch() returns trigger language plpgsql as $$
begin new.updated_at = now(); return new; end $$;

-- ------------------------------------------------------------
-- 1. Flotas / empresas contratantes + tarifas
-- ------------------------------------------------------------
create table if not exists tcgo_flotas (
  id               uuid primary key default gen_random_uuid(),
  owner_id         uuid not null default auth.uid(),
  nombre           text not null,
  tarifa_principal numeric(10,2) not null default 0,   -- 1ª entrega (por destinatario)
  tarifa_adicional numeric(10,2) not null default 0,   -- paquete 2º,3º... mismo destinatario
  umbral_kg        numeric(6,2)  not null default 5,   -- a partir de aquí = pesado
  supl_pesado      numeric(10,2) not null default 0,   -- suplemento fijo voluminoso/pesado
  supl_extra_kg    numeric(10,2) not null default 0,   -- € por kg sobre el umbral (opcional)
  num_sacas        int  not null default 5 check (num_sacas between 1 and 20),
  retorno_texto    text default 'Calle Pico Calderón 1, 46017 Valencia',
  retorno_lat      double precision,
  retorno_lng      double precision,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now()
);

-- ------------------------------------------------------------
-- 2. Jornadas (un día de reparto)
-- ------------------------------------------------------------
create table if not exists tcgo_jornadas (
  id          uuid primary key default gen_random_uuid(),
  owner_id    uuid not null default auth.uid(),
  flota_id    uuid references tcgo_flotas(id) on delete set null,
  fecha       date not null default current_date,
  tarifa      jsonb not null default '{}'::jsonb,       -- instantánea de tarifas al crearla
  route_meta  jsonb not null default '{}'::jsonb,       -- modo OSRM, aviso, origen GPS...
  estado      text not null default 'abierta' check (estado in ('abierta','cerrada')),
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);

-- ------------------------------------------------------------
-- 3. Paradas físicas (coordenada / portal)
-- ------------------------------------------------------------
create table if not exists tcgo_paradas (
  id             uuid primary key default gen_random_uuid(),
  owner_id       uuid not null default auth.uid(),
  jornada_id     uuid not null references tcgo_jornadas(id) on delete cascade,
  num            int,                 -- nº de parada etiquetado (estable)
  saca           int,
  orden          int,                 -- posición real en la ruta
  direccion      text,
  direccion_norm text not null,       -- clave: cp|calle_normalizada|numero
  cp             text,
  lat            double precision,
  lng            double precision,
  geo_conf       text,                -- exact | calle | baja | manual | cp
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now(),
  unique (jornada_id, direccion_norm)
);

-- ------------------------------------------------------------
-- 4. Entregas (dirección + destinatario) dentro de una parada
-- ------------------------------------------------------------
create table if not exists tcgo_entregas (
  id               uuid primary key default gen_random_uuid(),
  owner_id         uuid not null default auth.uid(),
  jornada_id       uuid not null references tcgo_jornadas(id) on delete cascade,
  parada_id        uuid references tcgo_paradas(id) on delete set null,
  entrega_key      text not null,     -- direccion_norm + destinatario_norm (o tel / id)
  letra            text,
  destinatario     text,
  telefono         text,
  estado           text not null default 'pendiente'
                   check (estado in ('pendiente','entregado','incidencia','dir_mal')),
  estado_at        timestamptz,
  nota             text,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  unique (jornada_id, entrega_key)
);

-- ------------------------------------------------------------
-- 5. Paquetes (cada waybill Cainiao)
-- ------------------------------------------------------------
create table if not exists tcgo_paquetes (
  id               uuid primary key default gen_random_uuid(),
  owner_id         uuid not null default auth.uid(),
  jornada_id       uuid not null references tcgo_jornadas(id) on delete cascade,
  parada_id        uuid references tcgo_paradas(id) on delete set null,
  entrega_id       uuid references tcgo_entregas(id) on delete set null,
  entrega_key      text,
  codigo           text not null,
  cp               text,              -- CP efectivo (dirección o 5 primeros dígitos del waybill)
  last4            text generated always as (right(codigo, 4)) stored,
  direccion        text,
  destinatario     text,
  telefono         text,
  peso_kg          numeric(6,2),
  bulto            text not null default 'normal' check (bulto in ('normal','pesado')),
  escaneado        boolean not null default false,
  escaneado_at     timestamptz,
  etiqueta_saca    int,               -- saca/parada que se escribió al escanear
  etiqueta_parada  int,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  unique (jornada_id, codigo)
);

-- ------------------------------------------------------------
-- 6. Cortes de facturación
-- ------------------------------------------------------------
create table if not exists tcgo_cortes (
  id            uuid primary key default gen_random_uuid(),
  owner_id      uuid not null default auth.uid(),
  flota_id      uuid references tcgo_flotas(id) on delete set null,
  desde         date not null,
  hasta         date not null,
  n_entregas    int  not null default 0,
  n_adicionales int  not null default 0,
  total_principal  numeric(12,2) not null default 0,
  total_adicional  numeric(12,2) not null default 0,
  total_suplementos numeric(12,2) not null default 0,
  total         numeric(12,2) not null default 0,
  detalle       jsonb not null default '[]'::jsonb,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now()
);

-- ------------------------------------------------------------
-- 7. Caché de geocodificación (compartida)
-- ------------------------------------------------------------
create table if not exists tcgo_geo_cache (
  key         text primary key,        -- cp|calle_normalizada|numero
  cp          text,
  query       text,
  lat         double precision not null,
  lng         double precision not null,
  conf        text,
  src         text default 'photon',   -- photon | manual
  owner_id    uuid default auth.uid(),
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);

-- ------------------------------------------------------------
-- Índices
-- ------------------------------------------------------------
create index if not exists idx_jornadas_owner_fecha  on tcgo_jornadas (owner_id, fecha);
create index if not exists idx_paradas_jornada       on tcgo_paradas (jornada_id, orden);
create index if not exists idx_entregas_jornada      on tcgo_entregas (jornada_id, estado);
create index if not exists idx_paquetes_jornada      on tcgo_paquetes (jornada_id);
create index if not exists idx_paquetes_codigo       on tcgo_paquetes (codigo);
create index if not exists idx_paquetes_last4        on tcgo_paquetes (jornada_id, last4);
create index if not exists idx_paquetes_entrega      on tcgo_paquetes (entrega_id);
create index if not exists idx_cortes_owner          on tcgo_cortes (owner_id, desde, hasta);
create index if not exists idx_geo_cp                on tcgo_geo_cache (cp);

-- Triggers updated_at
do $$
declare t text;
begin
  foreach t in array array['tcgo_flotas','tcgo_jornadas','tcgo_paradas','tcgo_entregas',
                           'tcgo_paquetes','tcgo_cortes','tcgo_geo_cache'] loop
    execute format('drop trigger if exists trg_touch on %I', t);
    execute format('create trigger trg_touch before update on %I for each row execute function tcgo_touch()', t);
  end loop;
end $$;

-- ------------------------------------------------------------
-- RLS: cada usuario (sesión anónima o con cuenta) sólo ve lo suyo
-- ------------------------------------------------------------
do $$
declare t text;
begin
  foreach t in array array['tcgo_flotas','tcgo_jornadas','tcgo_paradas','tcgo_entregas',
                           'tcgo_paquetes','tcgo_cortes'] loop
    execute format('alter table %I enable row level security', t);
    execute format('drop policy if exists "owner_all" on %I', t);
    execute format($p$create policy "owner_all" on %I for all to authenticated
                      using (owner_id = auth.uid()) with check (owner_id = auth.uid())$p$, t);
  end loop;
end $$;

-- Caché geo: lectura para toda sesión autenticada (las calles repetidas tardan 0 ms),
-- escritura sólo del autor.
alter table tcgo_geo_cache enable row level security;
drop policy if exists "geo_read"   on tcgo_geo_cache;
drop policy if exists "geo_insert" on tcgo_geo_cache;
drop policy if exists "geo_update" on tcgo_geo_cache;
create policy "geo_read"   on tcgo_geo_cache for select to authenticated using (true);
create policy "geo_insert" on tcgo_geo_cache for insert to authenticated with check (owner_id = auth.uid());
create policy "geo_update" on tcgo_geo_cache for update to authenticated
  using (owner_id = auth.uid()) with check (owner_id = auth.uid());
