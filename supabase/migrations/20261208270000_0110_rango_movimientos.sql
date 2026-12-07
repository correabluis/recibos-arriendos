-- =====================================================================================
-- 0110  Rango de movimientos en la ficha del contrato (ingresos) y del proveedor (egresos)
-- Proyecto Supabase "gestion-inmobiliaria" · 2026-12-07 · hilo «Ver movimiento por proveedor en egresos»
--
-- Qué hace
--   1. Datos (regla de oro):
--      - catálogo 'rango_movimientos' con los atajos del selector (6 y 12 meses, este año, año pasado, todo)
--      - tesoreria.parametro movimientos_meses_defecto = 12 (rango con el que abre la ficha)
--   2. privado.fn_rango_movimiento(atajo): fechas desde/hasta de un atajo (hasta = hoy; «todo» = sin límite)
--   3. public.pg_rangos_movimiento(): atajos con sus fechas y el de defecto (lo usan las dos fichas)
--   4. public.rc_contrato_movimientos(p_id, p_desde, p_hasta): todos los movimientos del contrato en el
--      rango, con saldo acumulado y saldo anterior. Misma fuente que rc_contrato (arriendos.v_cuenta_corriente);
--      reemplaza en la pantalla el «limit 12» de rc_contrato, que no se toca.
-- Seguridad: igual que rc_contrato (privado.fn_rc_rol; contrato vigente, en acuerdo de pago o rol admin).
-- No cambia datos de operación ni otras funciones. Reversión al final, comentada.
-- =====================================================================================
do $g$ begin
  if exists (select 1 from supabase_migrations.schema_migrations where version = '20261208270000') then
    raise exception 'El 0110 ya está aplicado: no hay que pegarlo otra vez (no se cambió nada)'; end if;
end $g$;

begin;

-- 1. Datos ---------------------------------------------------------------------------
insert into maestros.catalogo (lista, codigo, nombre, orden, activo) values
  ('rango_movimientos','6m','Últimos 6 meses',1,true),
  ('rango_movimientos','12m','Últimos 12 meses',2,true),
  ('rango_movimientos','anio','Este año',3,true),
  ('rango_movimientos','anio_ant','Año pasado',4,true),
  ('rango_movimientos','todo','Todo',5,true)
on conflict (lista, codigo) do nothing;

insert into tesoreria.parametro (clave, valor, observacion, vigente_desde)
select 'movimientos_meses_defecto', 12, 'Meses con que abre «Ver movimientos» en la ficha del contrato y del proveedor (Luis 2026-12-07).', date '2026-12-01'
 where not exists (select 1 from tesoreria.parametro p where p.clave = 'movimientos_meses_defecto');

-- 2. Fechas de un atajo ------------------------------------------------------------------
create or replace function privado.fn_rango_movimiento(p_atajo text, out desde date, out hasta date)
language plpgsql stable security definer set search_path to ''
as $$
declare v_hoy date := (now() at time zone 'America/Bogota')::date;
        v_anio int := extract(year from (now() at time zone 'America/Bogota'))::int;
begin
  hasta := v_hoy;
  if p_atajo = 'todo' then desde := null;
  elsif p_atajo = 'anio' then desde := make_date(v_anio, 1, 1);
  elsif p_atajo = 'anio_ant' then desde := make_date(v_anio - 1, 1, 1); hasta := make_date(v_anio - 1, 12, 31);
  elsif p_atajo ~ '^\d+m$' then desde := (v_hoy - make_interval(months => left(p_atajo, -1)::int))::date + 1;
  else raise exception 'Rango no válido' using errcode = '22023';
  end if;
end $$;
revoke all on function privado.fn_rango_movimiento(text) from public, anon, authenticated;

-- 3. Atajos para el selector ---------------------------------------------------------------
create or replace function public.pg_rangos_movimiento()
returns jsonb language plpgsql stable security definer set search_path to ''
as $$
declare v_def text := coalesce(privado.fn_parametro('movimientos_meses_defecto'), 12)::int || 'm';
        r jsonb;
begin
  if privado.fn_rol_actual() is null and privado.fn_rc_rol() is null then
    raise exception 'Sin permiso' using errcode = 'insufficient_privilege';
  end if;
  select coalesce(jsonb_agg(jsonb_build_object('codigo', k.codigo, 'nombre', k.nombre, 'desde', x.desde, 'hasta', x.hasta) order by k.orden), '[]'::jsonb)
    into r
    from maestros.catalogo k cross join lateral privado.fn_rango_movimiento(k.codigo) x
   where k.lista = 'rango_movimientos' and k.activo;
  return jsonb_build_object('atajos', r,
    'defecto', case when r @> jsonb_build_array(jsonb_build_object('codigo', v_def)) then v_def else r->0->>'codigo' end);
end $$;
revoke all on function public.pg_rangos_movimiento() from public, anon;
grant execute on function public.pg_rangos_movimiento() to authenticated;

-- 4. Movimientos del contrato en un rango ------------------------------------------------
create or replace function public.rc_contrato_movimientos(p_id bigint, p_desde date default null, p_hasta date default null)
returns jsonb language plpgsql stable security definer set search_path to ''
as $$
declare v_rol text := privado.fn_rc_rol(); r jsonb;
begin
  if not exists (select 1 from arriendos.contrato where id = p_id and (estado = 'vigente' or situacion_cobro = 'acuerdo_pago' or v_rol = 'admin')) then
    raise exception 'Contrato no disponible';
  end if;
  if p_desde is not null and p_hasta is not null and p_desde > p_hasta then
    raise exception 'La fecha inicial es posterior a la final' using errcode = '22023';
  end if;
  with mv as (
    select v.fecha, v.clase, v.detalle, v.cargo, v.abono, v.cargo_id, v.linea_id,
           sum(coalesce(v.cargo, 0) - coalesce(v.abono, 0)) over (order by v.fecha, coalesce(v.cargo_id, 0), coalesce(v.linea_id, 0)
                                                                  rows between unbounded preceding and current row) saldo
      from arriendos.v_cuenta_corriente v
     where v.contrato_id = p_id
  )
  select jsonb_build_object(
    'desde', p_desde, 'hasta', p_hasta,
    'saldo_anterior', coalesce((select sum(coalesce(cargo, 0) - coalesce(abono, 0)) from mv where p_desde is not null and fecha < p_desde), 0),
    'movimientos', coalesce((select jsonb_agg(jsonb_build_object('fecha', m.fecha, 'clase', m.clase, 'detalle', m.detalle, 'cargo', m.cargo, 'abono', m.abono, 'saldo', m.saldo,
                              'factura', g.factura_numero, 'factura_drive', g.factura_drive_id,
                              'comprobante_id', cp.id, 'pdf_drive', cp.pdf_drive_id, 'pdf_guardado', cp.pdf_storage_path is not null)
                              order by m.fecha desc, coalesce(m.cargo_id, 0) desc, coalesce(m.linea_id, 0) desc)
                       from mv m
                       left join arriendos.cargo g on g.id = m.cargo_id
                       left join tesoreria.comprobante_linea l on l.id = m.linea_id
                       left join tesoreria.comprobante cp on cp.id = l.comprobante_id
                      where (p_desde is null or m.fecha >= p_desde) and (p_hasta is null or m.fecha <= p_hasta)), '[]'::jsonb)
  ) into r;
  return r;
end $$;
revoke all on function public.rc_contrato_movimientos(bigint, date, date) from public, anon;
grant execute on function public.rc_contrato_movimientos(bigint, date, date) to authenticated;

insert into supabase_migrations.schema_migrations (version, name, statements)
values ('20261208270000', '0110_rango_movimientos', array['ver archivo 0110_rango_movimientos.sql']);

commit;

-- Reversión (solo si se necesita):
-- begin;
-- drop function if exists public.rc_contrato_movimientos(bigint, date, date);
-- drop function if exists public.pg_rangos_movimiento();
-- drop function if exists privado.fn_rango_movimiento(text);
-- update maestros.catalogo set activo = false where lista = 'rango_movimientos';
-- delete from supabase_migrations.schema_migrations where version = '20261208270000';
-- commit;
