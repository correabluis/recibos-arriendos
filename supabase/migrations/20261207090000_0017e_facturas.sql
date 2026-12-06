-- =====================================================================
-- 0017e Pantalla «Facturas de venta» (correr después de 0017e1)
-- public.pg_facturas_lista(p{sociedad})  solo lectura:
--   * resolucion  : resolución vigente, último número usado y números disponibles
--   * facturas    : documentos de venta de la empresa (con contrato y periodo que cubren)
--   * sin_factura : cánones vigentes sin factura desde que la empresa factura electrónicamente
--   * leidas      : facturas leídas de Drive (XML) que no están enlazadas a ningún cargo, con cargos sugeridos
-- public.pg_factura_enlazar(p{drive_id, cargo_id})  solo administrador:
--   enlaza una factura leída a un canon usando el camino que ya existe (cargo.factura_numero
--   -> trigger privado.fn_cargo_a_documento_venta crea el documento de venta). Solo si el total
--   de la factura es igual al canon + IVA; si no, hay que corregir el cargo primero.
-- No crea tablas ni cambia funciones existentes.
-- =====================================================================
begin;

insert into maestros.catalogo (lista, codigo, nombre, orden)
select 'formulario_app', 'facturas', 'Facturas de venta', 20
where not exists (select 1 from maestros.catalogo where lista = 'formulario_app' and codigo = 'facturas');

create or replace function public.pg_facturas_lista(p jsonb default '{}'::jsonb)
returns jsonb
language plpgsql
stable security definer
set search_path to ''
as $function$
declare v_soc bigint := nullif(p->>'sociedad', '')::bigint;
        v_hoy date := (now() at time zone 'America/Bogota')::date;
        r jsonb;
begin
  if not privado.fn_tiene_formulario('facturas') then
    raise exception 'Sin permiso para facturas' using errcode = 'insufficient_privilege';
  end if;
  if not privado.fn_sociedad_permitida(v_soc) then
    raise exception 'No tiene acceso a esa sociedad' using errcode = 'insufficient_privilege';
  end if;

  with soc as (
    select e.id, e.codigo, t.num_doc as nit,
           (select date_trunc('month', min(d.fecha_emision))::date from facturacion.documento_venta d
             where d.entidad_propia_id = e.id and d.anulado_en is null) as fe_desde
      from maestros.entidad_propia e join maestros.tercero t on t.id = e.tercero_id
     where (v_soc is null or e.id = v_soc) and e.id in (select privado.fn_sociedades_usuario())
  ),
  res as (
    select x.*, s.codigo as soc,
           (select max(d.numero::bigint) from facturacion.documento_venta d
             where d.resolucion_id = x.id and d.numero ~ '^\d+$') as ultimo_registrado
      from facturacion.resolucion_numeracion x join soc s on s.id = x.entidad_propia_id
     where x.anulado_en is null and x.tipo_documento = 'factura'
       and (x.vigente_hasta is null or x.vigente_hasta >= v_hoy)
  ),
  leidas as (
    -- el número más alto leído también cuenta como usado (puede no estar enlazado todavía)
    select l.*, s.id as soc_id, s.codigo as soc
      from privado.factura_venta_leida l join soc s on s.nit = l.nit_emisor
     where l.numero is not null and l.error is null
  ),
  cargo_k as (
    select c.id, c.periodo, c.valor, c.iva, c.tercero_id, c.entidad_propia_id, c.factura_numero, c.vence_el,
           k.id as contrato_id, k.codigo as contrato, t.nombre_mostrar as arrendatario, t.num_doc
      from arriendos.cargo c
      join arriendos.contrato_inmueble ci on ci.id = c.contrato_inmueble_id
      join arriendos.contrato k on k.id = ci.contrato_id
      join maestros.tercero t on t.id = c.tercero_id
     where c.estado = 'vigente' and c.tipo = 'canon' and c.entidad_propia_id in (select id from soc)
  )
  select jsonb_build_object(
    'hoy', v_hoy,
    'resoluciones', coalesce((select jsonb_agg(jsonb_build_object(
        'sociedad', x.soc, 'numero', x.numero_resolucion, 'prefijo', x.prefijo, 'desde', x.rango_desde, 'hasta', x.rango_hasta,
        'vigente_desde', x.vigente_desde, 'vigente_hasta', x.vigente_hasta, 'software', x.software,
        'ultimo', greatest(coalesce(x.ultimo_registrado, x.rango_desde - 1),
                           coalesce((select max(l.numero::bigint) from leidas l where l.soc_id = x.entidad_propia_id
                                      and l.numero ~ '^\d+$' and l.numero::bigint between x.rango_desde and x.rango_hasta), x.rango_desde - 1)),
        'dias_para_vencer', x.vigente_hasta - v_hoy) order by x.soc) from res x), '[]'::jsonb),
    'sin_resolucion', coalesce((select jsonb_agg(s.codigo order by s.codigo) from soc s
        where not exists (select 1 from res x where x.entidad_propia_id = s.id)), '[]'::jsonb),
    'facturas', coalesce((select jsonb_agg(f order by f->>'fecha' desc, f->>'numero' desc) from (
        select jsonb_build_object(
          'id', d.id, 'sociedad', s.codigo, 'tipo', d.tipo, 'prefijo', d.prefijo, 'numero', d.numero, 'fecha', d.fecha_emision,
          'cliente', t.nombre_mostrar, 'subtotal', d.subtotal, 'iva', d.iva, 'total', d.total, 'estado', d.estado_dian,
          'cufe', d.cufe, 'xml_drive', d.xml_drive_id, 'pdf_drive', d.pdf_drive_id,
          'cargos', (select jsonb_agg(jsonb_build_object('contrato', ck.contrato, 'periodo', ck.periodo, 'valor', dc.valor, 'iva', dc.iva) order by ck.periodo)
                       from facturacion.documento_venta_cargo dc join cargo_k ck on ck.id = dc.cargo_id where dc.documento_id = d.id)) f
          from facturacion.documento_venta d join soc s on s.id = d.entidad_propia_id join maestros.tercero t on t.id = d.tercero_id
         where d.anulado_en is null) q), '[]'::jsonb),
    'sin_factura', coalesce((select jsonb_agg(jsonb_build_object(
        'cargo_id', ck.id, 'sociedad', s.codigo, 'contrato', ck.contrato, 'arrendatario', ck.arrendatario,
        'periodo', ck.periodo, 'valor', ck.valor, 'iva', ck.iva) order by ck.contrato, ck.periodo)
        from cargo_k ck join soc s on s.id = ck.entidad_propia_id
       where s.fe_desde is not null and ck.periodo >= s.fe_desde and ck.periodo <= v_hoy
         and not exists (select 1 from facturacion.documento_venta_cargo dc join facturacion.documento_venta d on d.id = dc.documento_id
                          where dc.cargo_id = ck.id and d.anulado_en is null)), '[]'::jsonb),
    'leidas', coalesce((select jsonb_agg(jsonb_build_object(
        'drive_id', l.drive_id, 'sociedad', l.soc, 'numero', l.numero, 'fecha', l.fecha_emision, 'total', l.total,
        'cliente', (select t.nombre_mostrar from maestros.tercero t where t.num_doc = l.doc_adquiriente and t.anulado_en is null limit 1),
        'doc_cliente', l.doc_adquiriente,
        'sugeridos', (select jsonb_agg(jsonb_build_object('cargo_id', z.id, 'contrato', z.contrato, 'periodo', z.periodo,
                                                         'total', z.valor + z.iva, 'diferencia', l.total - (z.valor + z.iva)) order by z.ord)
                        from (select ck.*, abs(ck.periodo - date_trunc('month', l.fecha_emision)::date) + case when ck.valor + ck.iva = l.total then 0 else 1000 end as ord
                                from cargo_k ck
                               where ck.entidad_propia_id = l.soc_id and ck.num_doc = l.doc_adquiriente and ck.factura_numero is null
                                 and ck.periodo between (date_trunc('month', l.fecha_emision) - interval '2 month')::date
                                                    and (date_trunc('month', l.fecha_emision) + interval '1 month')::date
                               order by ord limit 3) z)) order by l.numero)
        from leidas l
       where not exists (select 1 from facturacion.documento_venta d where d.anulado_en is null and d.entidad_propia_id = l.soc_id
                           and ((l.cufe is not null and d.cufe = l.cufe) or d.numero = l.numero))), '[]'::jsonb)
  ) into r;
  return r;
end $function$;

create or replace function public.pg_factura_enlazar(p jsonb)
returns jsonb
language plpgsql
volatile security definer
set search_path to ''
as $function$
declare l record; c record; v_nit text; v_doc bigint;
begin
  if privado.fn_rol_actual() is distinct from 'admin' then
    raise exception 'Solo el administrador enlaza facturas' using errcode = 'insufficient_privilege';
  end if;
  select * into l from privado.factura_venta_leida where drive_id = p->>'drive_id';
  if l.drive_id is null or l.numero is null or l.cufe is null then raise exception 'Factura leída no encontrada o incompleta'; end if;
  select a.*, t.num_doc into c from arriendos.cargo a join maestros.tercero t on t.id = a.tercero_id
   where a.id = (p->>'cargo_id')::bigint for update of a;
  if c.id is null or c.estado <> 'vigente' then raise exception 'El cobro no existe o está anulado'; end if;
  if not privado.fn_sociedad_permitida(c.entidad_propia_id) then raise exception 'No tiene acceso a esa sociedad' using errcode = 'insufficient_privilege'; end if;
  select t.num_doc into v_nit from maestros.entidad_propia e join maestros.tercero t on t.id = e.tercero_id where e.id = c.entidad_propia_id;
  if v_nit is distinct from l.nit_emisor then raise exception 'La factura no la emitió la empresa de ese cobro'; end if;
  if c.num_doc is distinct from l.doc_adquiriente then raise exception 'La factura es de otro cliente (documento %)', l.doc_adquiriente; end if;
  if c.factura_numero is not null then raise exception 'Ese cobro ya tiene la factura %', c.factura_numero; end if;
  if c.valor + c.iva <> l.total then
    raise exception 'La factura suma % y el cobro % (diferencia %). Corrija primero el cobro.',
      l.total, c.valor + c.iva, l.total - (c.valor + c.iva);
  end if;
  if exists (select 1 from facturacion.documento_venta d where d.anulado_en is null and d.cufe = l.cufe) then
    raise exception 'Esa factura ya está registrada';
  end if;

  -- Camino existente: el trigger del cargo crea el documento de venta y su enlace
  update arriendos.cargo set factura_numero = l.numero, factura_cufe = l.cufe, factura_drive_id = l.drive_id where id = c.id;

  select d.id into v_doc from facturacion.documento_venta d where d.anulado_en is null and d.cufe = l.cufe;
  update facturacion.documento_venta d set resolucion_id = x.id
    from facturacion.resolucion_numeracion x
   where d.id = v_doc and d.resolucion_id is null and x.anulado_en is null and x.entidad_propia_id = d.entidad_propia_id
     and x.tipo_documento = 'factura' and x.prefijo = d.prefijo and d.numero ~ '^\d+$'
     and d.numero::bigint between x.rango_desde and x.rango_hasta;
  return jsonb_build_object('documento_id', v_doc, 'numero', l.numero);
end $function$;

revoke all on function public.pg_facturas_lista(jsonb) from public, anon;
revoke all on function public.pg_factura_enlazar(jsonb) from public, anon;
grant execute on function public.pg_facturas_lista(jsonb) to authenticated;
grant execute on function public.pg_factura_enlazar(jsonb) to authenticated;

insert into supabase_migrations.schema_migrations (version, name, statements)
values ('20261207090000', 'app_facturas_0017e',
        array['ver /mnt/project-files/fase2_arriendos/pantallas/sql/0017e_facturas.sql'])
on conflict (version) do nothing;

commit;
-- FIN 0017e (si ve esta línea en el editor, el archivo está completo)
