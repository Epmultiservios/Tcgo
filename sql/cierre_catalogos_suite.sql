-- CIERRE DE CATÁLOGOS COMPARTIDOS (PROPUESTA, NO APLICADO).
-- Problema: las tablas de catálogo de TC Fiscal / Gestión VE tienen SELECT using(true) para cualquier
-- usuario autenticado. Al abrir el registro de TcGo, una cuenta que solo usa TcGo podría leerlas.
-- Solución: solo leen quienes pertenecen a la suite (tienen Perfil o son Propietario).
-- No cambia nada para usuarios actuales de TC Fiscal / Gestión VE (todos tienen Perfil o Propietario).
-- Aplicar primero en esquemas de prueba (TcFiscalprueba, gestion_ve_prueba), luego en producción.

-- 1) Función de pertenencia (una por esquema de datos; security definer para no depender de RLS)
create or replace function public.es_usuario_suite() returns boolean
language sql stable security definer set search_path = '' as
$$ select exists(select 1 from public."Perfil" p where p."Id_Auth" = (select auth.uid()))
       or exists(select 1 from public."Propietario" p where p."Id_Auth" = (select auth.uid())) $$;
create or replace function "TcFiscalprueba".es_usuario_suite() returns boolean
language sql stable security definer set search_path = '' as
$$ select exists(select 1 from "TcFiscalprueba"."Perfil" p where p."Id_Auth" = (select auth.uid()))
       or exists(select 1 from "TcFiscalprueba"."Propietario" p where p."Id_Auth" = (select auth.uid())) $$;
revoke all on function public.es_usuario_suite(), "TcFiscalprueba".es_usuario_suite() from public, anon;
grant execute on function public.es_usuario_suite(), "TcFiscalprueba".es_usuario_suite() to authenticated;

-- 2) Catálogos de lectura abierta -> solo miembros de la suite
do $$
declare r record; fn text;
begin
  for r in
    select schemaname, tablename, policyname from pg_policies
    where cmd = 'SELECT' and roles::text ~ 'authenticated' and qual = 'true'
      and (schemaname, tablename, policyname) in (
        ('public','Aseguradora','aseguradora_select'), ('public','Categoria','lectura_comun'),
        ('public','Codigopostal','lectura_comun'), ('public','Contribuyente','lectura_comun'),
        ('public','IvaTemporal','ivatemporal_select'), ('public','Tasaimpuesto','lectura_comun'),
        ('public','Tipocontacto','lectura_comun'), ('public','Tipomovimiento','lectura_comun'),
        ('TcFiscalprueba','Aseguradora','aseguradora_select'), ('TcFiscalprueba','Categoria','lectura_comun'),
        ('TcFiscalprueba','Codigopostal','lectura_comun'), ('TcFiscalprueba','Contribuyente','lectura_comun'),
        ('TcFiscalprueba','IvaTemporal','ivatemporal_select'), ('TcFiscalprueba','Tasaimpuesto','lectura_comun'),
        ('TcFiscalprueba','Tipocontacto','lectura_comun'), ('TcFiscalprueba','Tipomovimiento','lectura_comun'),
        ('gestion_ve','tasas_iva','lectura'), ('gestion_ve','plantillas_rubro','lectura'),
        ('gestion_ve_prueba','tasas_iva','lectura'), ('gestion_ve_prueba','plantillas_rubro','lectura'))
  loop
    fn := case when r.schemaname in ('TcFiscalprueba','gestion_ve_prueba') then '"TcFiscalprueba".es_usuario_suite()' else 'public.es_usuario_suite()' end;
    execute format('alter policy %I on %I.%I using (%s)', r.policyname, r.schemaname, r.tablename, fn);
  end loop;
end $$;

-- 3) Categoria: el insert dejaba pasar a quien no tiene rol (mi_rol() null IS DISTINCT FROM 'operario')
alter policy categoria_insert on public."Categoria"
  with check ((select public.mi_rol()) is distinct from 'operario' and public.es_usuario_suite());
alter policy categoria_insert on "TcFiscalprueba"."Categoria"
  with check ((select "TcFiscalprueba".mi_rol()) is distinct from 'operario' and "TcFiscalprueba".es_usuario_suite());
