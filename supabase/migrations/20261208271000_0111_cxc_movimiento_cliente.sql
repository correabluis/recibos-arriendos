-- =====================================================================================
-- 0111  Ingresos con el esquema de Egresos: Cuentas por cobrar y Movimiento por cliente
-- Proyecto Supabase "gestion-inmobiliaria" · 2026-12-08 · hilo «Ver movimiento por proveedor en egresos»
--
-- Qué hace (simétrico a pg_cxp_consulta / pg_proveedor_relacion / pg_proveedores_buscar):
--   1. Datos: formularios 'cuentas_por_cobrar' y 'clientes' (permiso por usuario, formulario_app);
--      parámetro cxc_dias_acuerdo (cuotas de acuerdos de pago que se muestran por anticipado).
--   2. privado.fn_contrato_cliente(contrato): el cliente del contrato = pagador del acuerdo si la cartera va por
--      acuerdo (C12 → Reyson), si no el arrendatario principal.
--   3. privado.fn_cartera_cargos(contratos[]): cada cobro causado (arriendos.cargo) con lo abonado, el saldo y
--      los comprobantes que lo pagaron. Mismo orden FIFO que arriendos.v_antiguedad_cartera (el saldo de cada
--      cobro es el mismo); los abonos salen de arriendos.v_cuenta_corriente (fuente única).
--   4. public.pg_cxc_consulta(p): lo que deben los clientes, por vencimiento (forma igual a pg_cxp_consulta).
--      Contratos en acuerdo de pago: cuotas pendientes del acuerdo, no los cánones viejos (igual que 0100).
--   5. public.pg_cliente_relacion(p): cobros, abonos, retenciones y saldo de un cliente (forma igual a
--      pg_proveedor_relacion).  public.pg_clientes_buscar(): clientes para el buscador.
-- Seguridad: formulario + empresas visibles del usuario (privado.fn_sociedad_permitida / fn_sociedades_usuario).
-- Solo lectura: no cambia datos de operación. Reversión al final, comentada.
-- =====================================================================================
do $g$ begin
  if exists (select 1 from supabase_migrations.schema_migrations where version = '20261208271000') then
    raise exception 'El 0111 ya está aplicado: no hay que pegarlo otra vez (no se cambió nada)'; end if;
  if not exists (select 1 from supabase_migrations.schema_migrations where version = '20261208270000') then
    raise exception 'Falta el 0110: aplíquelo primero (no se cambió nada)'; end if;
end $g$;

begin;

-- 1. Datos ---------------------------------------------------------------------------
insert into maestros.catalogo (lista, codigo, nombre, orden, activo) values
  ('formulario_app','cuentas_por_cobrar','Cuentas por cobrar',2,true),
  ('formulario_app','clientes','Movimiento por cliente',2,true)
on conflict (lista, codigo) do nothing;

insert into tesoreria.parametro (clave, valor, observacion, vigente_desde)
select 'cxc_dias_acuerdo', 31, 'Días hacia adelante con que «Cuentas por cobrar» muestra las cuotas de un acuerdo de pago (las demás no han vencido) (Luis 2026-12-08).', date '2026-12-01'
 where not exists (select 1 from tesoreria.parametro p where p.clave = 'cxc_dias_acuerdo');

-- 2. Cliente de un contrato ----------------------------------------------------------------
create or replace function privado.fn_contrato_cliente(p_contrato bigint)
returns bigint language sql stable security definer set search_path to ''
as $$
  select coalesce(
    (select a.pagador_tercero_id from arriendos.acuerdo_pago a
       join arriendos.contrato k on k.id = a.contrato_id
       join arriendos.situacion_cobro s on s.codigo = k.situacion_cobro and s.cartera_por_acuerdo
      where a.contrato_id = p_contrato order by a.fecha desc, a.id desc limit 1),
    (select p.tercero_id from arriendos.contrato_parte p where p.contrato_id = p_contrato and p.rol = 'arrendatario'
      order by p.principal desc nulls last, p.fecha_hasta desc nulls first, p.fecha_desde desc nulls last limit 1))
$$;
revoke all on function privado.fn_contrato_cliente(bigint) from public, anon, authenticated;

-- 3. Cobros causados con lo abonado (FIFO, igual que v_antiguedad_cartera) -------------------
create or replace function privado.fn_cartera_cargos(p_contratos bigint[])
returns table (contrato_id bigint, entidad_propia_id bigint, cargo_id bigint, fecha date, vence date, tipo text,
               factura text, factura_drive text, inmueble_id bigint, valor numeric, iva numeric, total numeric,
               abonado numeric, saldo numeric, retencion numeric, cobros jsonb)
language sql stable security definer set search_path to ''
as $$
  with g as (
    select ci.contrato_id, g.entidad_propia_id, g.id cargo_id, g.fecha_desde, g.vence_el, g.tipo, g.factura_numero, g.factura_drive_id,
           ci.inmueble_id, g.valor::numeric valor, g.iva::numeric iva, (g.valor + g.iva)::numeric total,
           sum((g.valor + g.iva)::numeric) over (partition by ci.contrato_id, g.entidad_propia_id order by g.fecha_desde, g.id) acum
      from arriendos.cargo g join arriendos.contrato_inmueble ci on ci.id = g.contrato_inmueble_id
     where g.estado = 'vigente' and ci.contrato_id = any(p_contratos)
  ), a as (
    select v.contrato_id, v.entidad_propia_id, v.fecha, v.clase, v.detalle, v.abono::numeric valor, coalesce(l.retencion, 0)::numeric retencion,
           cp.id comprobante_id, vc.codigo, cp.pdf_storage_path pdf, cp.pdf_drive_id,
           sum(v.abono::numeric) over (partition by v.contrato_id, v.entidad_propia_id order by v.fecha, coalesce(v.linea_id, 0), v.origen) acum
      from arriendos.v_cuenta_corriente v
      left join tesoreria.comprobante_linea l on l.id = v.linea_id
      left join tesoreria.comprobante cp on cp.id = l.comprobante_id
      left join tesoreria.v_comprobante vc on vc.id = cp.id
     where v.clase <> 'cargo' and v.contrato_id = any(p_contratos)
  )
  select g.contrato_id, g.entidad_propia_id, g.cargo_id, g.fecha_desde, g.vence_el, g.tipo, g.factura_numero, g.factura_drive_id, g.inmueble_id,
         g.valor, g.iva, g.total,
         coalesce(sum(x.ap), 0), g.total - coalesce(sum(x.ap), 0),
         coalesce(round(sum(x.ap * x.retencion / nullif(x.valor, 0))), 0),
         coalesce(jsonb_agg(jsonb_build_object('codigo', coalesce(x.codigo, x.detalle), 'fecha', x.fecha, 'valor', x.ap, 'clase', x.clase,
                                               'comprobante_id', x.comprobante_id, 'pdf', x.pdf, 'pdf_drive', x.pdf_drive_id) order by x.fecha)
                  filter (where x.ap > 0), '[]'::jsonb)
    from g
    left join lateral (
      select a.*, least(g.acum, a.acum) - greatest(g.acum - g.total, a.acum - a.valor) ap
        from a where a.contrato_id = g.contrato_id and a.entidad_propia_id = g.entidad_propia_id
         and a.acum > g.acum - g.total and a.acum - a.valor < g.acum) x on true
   group by g.contrato_id, g.entidad_propia_id, g.cargo_id, g.fecha_desde, g.vence_el, g.tipo, g.factura_numero, g.factura_drive_id,
            g.inmueble_id, g.valor, g.iva, g.total
$$;
revoke all on function privado.fn_cartera_cargos(bigint[]) from public, anon, authenticated;

-- 4. Cuentas por cobrar ------------------------------------------------------------------
create or replace function public.pg_cxc_consulta(p jsonb default '{}'::jsonb)
returns jsonb language plpgsql stable security definer set search_path to ''
as $$
declare v_rol text := privado.fn_rol_actual(); v_ent bigint := nullif(p->>'entidad_id','')::bigint;
        v_hoy date := (now() at time zone 'America/Bogota')::date;
        v_adel int := coalesce(privado.fn_parametro('cxc_dias_acuerdo'), 31)::int;
        v_k bigint[]; v_docs jsonb;
begin
  if not privado.fn_tiene_formulario('cuentas_por_cobrar') then raise exception 'Sin permiso' using errcode = 'insufficient_privilege'; end if;
  if not privado.fn_sociedad_permitida(v_ent) then raise exception 'No tiene acceso a esa sociedad' using errcode = 'insufficient_privilege'; end if;
  select array_agg(distinct ci.contrato_id) into v_k
    from arriendos.cargo g join arriendos.contrato_inmueble ci on ci.id = g.contrato_inmueble_id
   where g.estado = 'vigente' and g.entidad_propia_id in (select s from privado.fn_sociedades_usuario() s where v_ent is null or s = v_ent);

  with d as (
    -- Cobros de contratos con cartera ordinaria o judicial
    select 'C' || c.cargo_id id, c.entidad_propia_id, k.id contrato_id, k.codigo contrato, c.tipo,
           (select x.nombre from maestros.catalogo x where x.lista = 'tipo_cargo' and x.codigo = c.tipo) tipo_n,
           c.factura numero, c.fecha, coalesce(c.vence, c.fecha) vence, c.total, c.retencion ret, c.abonado, c.saldo,
           to_char(c.fecha, 'YYYY-MM') periodo, c.factura_drive soporte, c.inmueble_id, null::int cuota
      from privado.fn_cartera_cargos(v_k) c
      join arriendos.contrato k on k.id = c.contrato_id
      join arriendos.situacion_cobro s on s.codigo = k.situacion_cobro and s.cargos_en_cartera
     where c.saldo > 0 and (v_ent is null or c.entidad_propia_id = v_ent)
    union all
    -- Contratos en acuerdo de pago: sus cuotas (vencidas y las próximas del parámetro)
    select 'A' || q.acuerdo_id || '-' || q.numero, (select g.entidad_propia_id from arriendos.cargo g join arriendos.contrato_inmueble ci on ci.id = g.contrato_inmueble_id
                                                     where ci.contrato_id = k.id and g.estado = 'vigente' order by g.fecha_desde desc limit 1),
           k.id, k.codigo, 'cuota_acuerdo', 'Cuota ' || q.numero || ' del acuerdo ' || coalesce(ap.radicado, ''),
           null, q.vencimiento, q.vencimiento, q.valor::numeric, 0, q.valor - q.pendiente, q.pendiente,
           to_char(q.vencimiento, 'YYYY-MM'), null, null, q.numero::int
      from arriendos.v_acuerdo_cuota q
      join arriendos.acuerdo_pago ap on ap.id = q.acuerdo_id
      join arriendos.contrato k on k.id = ap.contrato_id
      join arriendos.situacion_cobro s on s.codigo = k.situacion_cobro and s.cartera_por_acuerdo
     where q.pendiente > 0 and q.vencimiento <= v_hoy + v_adel and k.id = any(v_k)
  ), dd as (
    select d.*, privado.fn_contrato_cliente(d.contrato_id) ter_id from d where v_ent is null or d.entidad_propia_id = v_ent
  )
  select jsonb_agg(jsonb_build_object('id', dd.id, 'soc', e.codigo, 'soc_n', te.nombre_mostrar, 'ter', t.codigo, 'cli', t.nombre_mostrar,
           'tipo_doc', t.tipo_doc, 'doc', t.num_doc, 'dv', t.dv, 'tipo', dd.tipo, 'tipo_n', dd.tipo_n, 'numero', dd.numero,
           'contrato', dd.contrato, 'contrato_id', dd.contrato_id, 'periodo', dd.periodo, 'cuota', dd.cuota,
           'inmueble', (select i.codigo || ' · ' || i.direccion from maestros.inmueble i where i.id = dd.inmueble_id),
           'fecha', dd.fecha, 'vence', dd.vence, 'dias', v_hoy - dd.vence, 'total', dd.total, 'ret', dd.ret, 'abonado', dd.abonado, 'saldo', dd.saldo,
           'soporte', dd.soporte, 'entidad_id', dd.entidad_propia_id)
         order by dd.vence, t.nombre_mostrar, dd.id) into v_docs
    from dd
    join maestros.entidad_propia e on e.id = dd.entidad_propia_id join maestros.tercero te on te.id = e.tercero_id
    left join maestros.tercero t on t.id = dd.ter_id;

  return jsonb_build_object('rol', v_rol, 'hoy', v_hoy, 'docs', coalesce(v_docs, '[]'::jsonb),
    'sociedades', (select jsonb_agg(jsonb_build_object('id', e.id, 'codigo', e.codigo, 'n', t.nombre_mostrar) order by t.nombre_mostrar)
                     from maestros.entidad_propia e join maestros.tercero t on t.id = e.tercero_id
                    where e.activa and e.id in (select privado.fn_sociedades_usuario())));
end $$;
revoke all on function public.pg_cxc_consulta(jsonb) from public, anon;
grant execute on function public.pg_cxc_consulta(jsonb) to authenticated;

-- 5. Clientes: buscador y movimiento ----------------------------------------------------------
create or replace function public.pg_clientes_buscar()
returns jsonb language plpgsql stable security definer set search_path to ''
as $$
declare r jsonb;
begin
  if not (privado.fn_tiene_formulario('clientes') or privado.fn_tiene_formulario('cuentas_por_cobrar') or privado.fn_tiene_formulario('subir_ingreso')) then
    raise exception 'Sin permiso' using errcode = 'insufficient_privilege'; end if;
  select jsonb_agg(jsonb_build_object('codigo', t.codigo, 'nombre', t.nombre_mostrar, 'doc', t.num_doc, 'tipo_doc', t.tipo_doc, 'dv', t.dv) order by t.nombre_mostrar)
    into r
    from maestros.tercero t
   where t.id in (
     select x.ter from (
       select p.tercero_id ter, p.contrato_id from arriendos.contrato_parte p where p.rol = 'arrendatario'
       union select a.pagador_tercero_id, a.contrato_id from arriendos.acuerdo_pago a where a.pagador_tercero_id is not null) x
      where exists (select 1 from arriendos.cargo g join arriendos.contrato_inmueble ci on ci.id = g.contrato_inmueble_id
                     where ci.contrato_id = x.contrato_id and g.entidad_propia_id in (select privado.fn_sociedades_usuario())));
  return coalesce(r, '[]'::jsonb);
end $$;
revoke all on function public.pg_clientes_buscar() from public, anon;
grant execute on function public.pg_clientes_buscar() to authenticated;

create or replace function public.pg_cliente_relacion(p jsonb)
returns jsonb language plpgsql stable security definer set search_path to ''
as $$
declare v_ter bigint := coalesce(nullif(p->>'tercero_id','')::bigint, (select id from maestros.tercero where codigo = nullif(p->>'tercero_codigo','')));
        v_ent bigint := nullif(p->>'entidad_id','')::bigint; v_desde date := nullif(p->>'desde','')::date; v_hasta date := nullif(p->>'hasta','')::date;
        v_k bigint[]; r jsonb;
begin
  if not privado.fn_tiene_formulario('clientes') then raise exception 'Sin permiso' using errcode = 'insufficient_privilege'; end if;
  if v_ent is not null and not privado.fn_sociedad_permitida(v_ent) then raise exception 'No tiene acceso a esa sociedad' using errcode = 'insufficient_privilege'; end if;
  if v_ter is null then
    return jsonb_build_object('sociedades', (select jsonb_agg(jsonb_build_object('id', e.id, 'codigo', e.codigo, 'n', t.nombre_mostrar) order by t.nombre_mostrar)
                     from maestros.entidad_propia e join maestros.tercero t on t.id = e.tercero_id
                    where e.activa and e.id in (select privado.fn_sociedades_usuario())));
  end if;
  select array_agg(distinct x.contrato_id) into v_k from (
    select p2.contrato_id from arriendos.contrato_parte p2 where p2.rol = 'arrendatario' and p2.tercero_id = v_ter
    union select a.contrato_id from arriendos.acuerdo_pago a where a.pagador_tercero_id = v_ter) x;

  with c as (
    select c.*, k.codigo contrato, e.codigo soc, te.nombre_mostrar soc_n,
           (select i.codigo || ' · ' || i.direccion from maestros.inmueble i where i.id = c.inmueble_id) inmueble,
           (select x.nombre from maestros.catalogo x where x.lista = 'tipo_cargo' and x.codigo = c.tipo) tipo_n
      from privado.fn_cartera_cargos(v_k) c
      join arriendos.contrato k on k.id = c.contrato_id
      join maestros.entidad_propia e on e.id = c.entidad_propia_id join maestros.tercero te on te.id = e.tercero_id
     where c.entidad_propia_id in (select privado.fn_sociedades_usuario())
       and (v_ent is null or c.entidad_propia_id = v_ent)
  ), ab as (   -- todos los abonos (también los que pasan de lo causado: saldo a favor)
    select v.contrato_id, v.entidad_propia_id, v.fecha, v.abono::numeric valor, coalesce(l.retencion, 0)::numeric ret
      from arriendos.v_cuenta_corriente v left join tesoreria.comprobante_linea l on l.id = v.linea_id
     where v.clase <> 'cargo' and v.contrato_id = any(v_k)
       and v.entidad_propia_id in (select privado.fn_sociedades_usuario()) and (v_ent is null or v.entidad_propia_id = v_ent)
  ), cf as (
    select * from c where (v_desde is null or c.fecha >= v_desde) and (v_hasta is null or c.fecha <= v_hasta)
  )
  select jsonb_build_object(
    'cliente', (select jsonb_build_object('id', t.id, 'codigo', t.codigo, 'nombre', t.nombre_mostrar, 'num_doc', t.num_doc, 'tipo_doc', t.tipo_doc, 'dv', t.dv) from maestros.tercero t where t.id = v_ter),
    'contratos', (select jsonb_agg(distinct c.contrato) from c),
    'resumen', jsonb_build_object('n', (select count(*) from cf), 'facturado', (select coalesce(sum(total), 0) from cf), 'iva', (select coalesce(sum(iva), 0) from cf),
                 'retenciones', (select coalesce(sum(retencion), 0) from cf), 'pagado', (select coalesce(sum(abonado), 0) from cf), 'saldo', (select coalesce(sum(saldo), 0) from cf),
                 'causado_total', (select coalesce(sum(total), 0) from c), 'abonado_total', (select coalesce(sum(valor), 0) from ab),
                 'saldo_total', (select coalesce(sum(total), 0) from c) - (select coalesce(sum(valor), 0) from ab)),
    'por_sociedad', (select jsonb_agg(z order by z->>'n') from (
        select jsonb_build_object('n', soc_n, 'codigo', soc, 'docs', count(*), 'facturado', sum(total), 'pagado', sum(abonado), 'saldo', sum(saldo)) z
          from cf group by soc_n, soc) s),
    'docs', coalesce((select jsonb_agg(jsonb_build_object('id', cf.cargo_id, 'f', cf.fecha, 'vence', cf.vence, 'tipo', cf.tipo, 'tipo_n', cf.tipo_n, 'numero', cf.factura,
                 'soc', cf.soc, 'soc_n', cf.soc_n, 'contrato', cf.contrato, 'inmueble', cf.inmueble, 'periodo', to_char(cf.fecha, 'YYYY-MM'),
                 'subtotal', cf.valor, 'iva', cf.iva, 'total', cf.total, 'ret', cf.retencion, 'pagado', cf.abonado, 'saldo', cf.saldo,
                 'pagos', cf.cobros, 'soporte_drive_id', cf.factura_drive) order by cf.fecha, cf.cargo_id) from cf), '[]'::jsonb)
  ) into r;
  return r;
end $$;
revoke all on function public.pg_cliente_relacion(jsonb) from public, anon;
grant execute on function public.pg_cliente_relacion(jsonb) to authenticated;

insert into supabase_migrations.schema_migrations (version, name, statements)
values ('20261208271000', '0111_cxc_movimiento_cliente', array['ver archivo 0111_cxc_movimiento_cliente.sql']);

commit;

-- Reversión (solo si se necesita):
-- begin;
-- drop function if exists public.pg_cliente_relacion(jsonb);
-- drop function if exists public.pg_clientes_buscar();
-- drop function if exists public.pg_cxc_consulta(jsonb);
-- drop function if exists privado.fn_cartera_cargos(bigint[]);
-- drop function if exists privado.fn_contrato_cliente(bigint);
-- update maestros.catalogo set activo = false where lista = 'formulario_app' and codigo in ('cuentas_por_cobrar','clientes');
-- delete from supabase_migrations.schema_migrations where version = '20261208271000';
-- commit;
