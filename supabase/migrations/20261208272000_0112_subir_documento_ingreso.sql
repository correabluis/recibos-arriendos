-- =====================================================================================
-- 0112  Ingresos > «Subir factura o recibo»: factura de venta o soporte de pago del cliente
-- Proyecto Supabase "gestion-inmobiliaria" · 2026-12-08 · hilo «Ver movimiento por proveedor en egresos»
-- Requiere 0111 aplicado (usa privado.fn_contrato_cliente).
--
-- Qué hace (simétrico a «Subir factura o recibo» de Egresos, captura.documento_entrante):
--   1. Catálogos y parámetros (regla de oro): tipo_doc_ingreso (factura de venta / soporte de pago del cliente),
--      estado_doc_ingreso (textos de estado), formulario 'subir_ingreso'; doc_ingreso_dias_cruce = 5,
--      doc_ingreso_dias_max = 120.
--   2. captura.documento_ingreso (datos, con auditoría, sello y sin borrado) y captura.documento_ingreso_archivo
--      (el archivo, inmutable; separado para no copiar el archivo en el log de auditoría).
--   3. privado.fn_doc_ingreso_enlazar(id): une el documento con lo que ya existe, sin inventar nada:
--        - soporte de pago → el comprobante de ingreso (CI/HI) de ese contrato, de la misma empresa, por el mismo
--          valor (bruto o neto de retención) y fecha ±5 días; si hay UNO solo, el archivo queda como soporte del
--          comprobante (tesoreria.comprobante_soporte, origen 'formulario'). Si no hay, queda «esperando el
--          comprobante» y se vuelve a cruzar cada vez que se abre la pantalla (CI nace en Registrar ingreso, criterio 9).
--        - factura de venta → el cobro (arriendos.cargo) del contrato con ese número de factura, o, si no lo tiene,
--          el único cobro del mismo mes por el mismo total. No modifica el cobro.
--   4. RPC: pg_doc_ingreso_contexto, pg_doc_ingreso_contratos, pg_doc_ingreso_subir, pg_doc_ingreso_archivo,
--      pg_doc_ingreso_anular (solo admin, con motivo).
-- Seguridad: formulario 'subir_ingreso' + empresas del usuario. Tablas con RLS y sin acceso directo.
-- Reversión al final, comentada.
-- =====================================================================================
do $g$ begin
  if exists (select 1 from supabase_migrations.schema_migrations where version = '20261208272000') then
    raise exception '0112 ya está aplicado (registro 20261208272000).'; end if;
  if not exists (select 1 from supabase_migrations.schema_migrations where version = '20261208271000') then
    raise exception 'Primero aplique 0111 (registro 20261208271000).'; end if;
end $g$;

begin;

-- 1. Catálogos y parámetros ------------------------------------------------------------
insert into maestros.catalogo (lista, codigo, nombre, orden, activo) values
  ('formulario_app','subir_ingreso','Subir factura o recibo (ingresos)',2,true),
  ('tipo_doc_ingreso','factura_venta','Factura de venta',1,true),
  ('tipo_doc_ingreso','pago_cliente','Soporte de pago del cliente',2,true),
  ('estado_doc_ingreso','pendiente','Esperando el comprobante de ingreso',1,true),
  ('estado_doc_ingreso','pendiente_factura','Sin cobro con ese número de factura',2,true),
  ('estado_doc_ingreso','enlazado','Unido al comprobante',3,true),
  ('estado_doc_ingreso','enlazado_factura','Unida al cobro',4,true),
  ('estado_doc_ingreso','anulado','Anulado',5,true)
on conflict (lista, codigo) do nothing;

insert into tesoreria.parametro (clave, valor, observacion, vigente_desde)
select x.c, x.v, x.o, date '2026-12-01'
  from (values ('doc_ingreso_dias_cruce', 5::numeric, 'Días de diferencia entre la fecha del soporte de pago y la del comprobante de ingreso para unirlos (Luis 2026-12-07: ±5 días).'),
               ('doc_ingreso_dias_max', 120::numeric, 'Antigüedad máxima (días) de un documento que se sube en Ingresos > Subir factura o recibo.')) x(c, v, o)
 where not exists (select 1 from tesoreria.parametro p where p.clave = x.c);

-- 2. Tablas ---------------------------------------------------------------------------
create table captura.documento_ingreso (
  id bigint generated always as identity primary key,
  tipo text not null,
  entidad_propia_id bigint not null references maestros.entidad_propia(id),
  tercero_id bigint not null references maestros.tercero(id),
  contrato_id bigint not null references arriendos.contrato(id),
  numero text,
  valor bigint not null check (valor > 0),
  fecha date not null,
  cuenta_id bigint references maestros.cuenta(id),
  descripcion text,
  nombre_archivo text,
  mime text not null,
  sha256 text not null,
  estado text not null default 'pendiente',
  comprobante_id bigint references tesoreria.comprobante(id),
  comprobante_soporte_id bigint references tesoreria.comprobante_soporte(id),
  cargo_id bigint references arriendos.cargo(id),
  motivo text,
  enlazado_en timestamptz,
  subido_por_tercero_id bigint references maestros.tercero(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  creado_por uuid,
  actualizado_por uuid,
  anulado_en timestamptz,
  anulado_por uuid,
  motivo_anulacion text,
  unique (contrato_id, sha256)
);
comment on table captura.documento_ingreso is 'Ingresos > Subir factura o recibo: facturas de venta y soportes de pago de clientes, unidos al cobro o al CI (0112).';
create index on captura.documento_ingreso (estado) where anulado_en is null;
create index on captura.documento_ingreso (entidad_propia_id, fecha);

create table captura.documento_ingreso_archivo (
  documento_id bigint primary key references captura.documento_ingreso(id),
  contenido bytea not null,
  creado_en timestamptz not null default now()
);

alter table captura.documento_ingreso enable row level security;
alter table captura.documento_ingreso_archivo enable row level security;
revoke all on captura.documento_ingreso, captura.documento_ingreso_archivo from public, anon, authenticated;

create trigger trg_documento_ingreso_sello before insert or update on captura.documento_ingreso
  for each row execute function privado.fn_sello_actor();
create trigger trg_documento_ingreso_auditoria after insert or update or delete on captura.documento_ingreso
  for each row execute function privado.fn_auditar();
create trigger trg_documento_ingreso_sin_delete before delete on captura.documento_ingreso
  for each row execute function privado.fn_bloquear_delete();
create trigger trg_documento_ingreso_archivo_inmutable before update or delete on captura.documento_ingreso_archivo
  for each row execute function privado.fn_registro_inmutable();

-- 3. Cruce con lo que existe ---------------------------------------------------------------
create or replace function privado.fn_doc_ingreso_enlazar(p_id bigint)
returns text language plpgsql security definer set search_path to ''
as $$
declare d captura.documento_ingreso; v_k int := coalesce(privado.fn_parametro('doc_ingreso_dias_cruce'), 5)::int;
        v_c bigint[]; v_s bigint; v_num text;
begin
  select * into d from captura.documento_ingreso where id = p_id for update;
  if not found or d.anulado_en is not null or d.estado in ('enlazado', 'enlazado_factura') then return d.estado; end if;

  if d.tipo = 'pago_cliente' then
    select array_agg(c.id) into v_c from tesoreria.comprobante c
     where c.tipo in ('CI', 'HI') and c.anulado_en is null and c.estado <> 'anulado' and not coalesce(c.es_prueba, false)
       and c.entidad_propia_id = d.entidad_propia_id
       and c.fecha_pago between d.fecha - v_k and d.fecha + v_k
       and exists (select 1 from tesoreria.comprobante_linea l where l.comprobante_id = c.id and l.contrato_id = d.contrato_id)
       and d.valor in ((select sum(l.valor_bruto) from tesoreria.comprobante_linea l where l.comprobante_id = c.id),
                       (select sum(l.valor_bruto - coalesce(l.retencion, 0)) from tesoreria.comprobante_linea l where l.comprobante_id = c.id));
    if coalesce(array_length(v_c, 1), 0) = 1 then
      insert into tesoreria.comprobante_soporte (comprobante_id, contenido, mime, origen, origen_ref, nombre, sha256)
      select v_c[1], a.contenido, d.mime, 'formulario', 'documento_ingreso:' || d.id, d.nombre_archivo, d.sha256
        from captura.documento_ingreso_archivo a where a.documento_id = d.id
      on conflict (comprobante_id, sha256) do nothing
      returning id into v_s;
      if v_s is null then select s.id into v_s from tesoreria.comprobante_soporte s where s.comprobante_id = v_c[1] and s.sha256 = d.sha256; end if;
      update captura.documento_ingreso set estado = 'enlazado', comprobante_id = v_c[1], comprobante_soporte_id = v_s, enlazado_en = now(), motivo = null
       where id = d.id;
      return 'enlazado';
    end if;
    update captura.documento_ingreso set motivo = case when coalesce(array_length(v_c, 1), 0) > 1
        then 'Hay ' || array_length(v_c, 1) || ' comprobantes posibles: el administrador escoge.' else null end where id = d.id;
    return 'pendiente';
  end if;

  -- factura de venta
  v_num := nullif(ltrim(regexp_replace(coalesce(d.numero, ''), '[^0-9]', '', 'g'), '0'), '');   -- solo los dígitos: «FE-670» = «670»
  select array_agg(g.id) into v_c from arriendos.cargo g join arriendos.contrato_inmueble ci on ci.id = g.contrato_inmueble_id
   where ci.contrato_id = d.contrato_id and g.estado = 'vigente' and g.entidad_propia_id = d.entidad_propia_id
     and v_num is not null and ltrim(regexp_replace(coalesce(g.factura_numero, ''), '[^0-9]', '', 'g'), '0') = v_num;
  if coalesce(array_length(v_c, 1), 0) = 0 then
    select array_agg(g.id) into v_c from arriendos.cargo g join arriendos.contrato_inmueble ci on ci.id = g.contrato_inmueble_id
     where ci.contrato_id = d.contrato_id and g.estado = 'vigente' and g.entidad_propia_id = d.entidad_propia_id
       and g.factura_numero is null and (g.valor + g.iva) = d.valor
       and date_trunc('month', g.fecha_desde) = date_trunc('month', d.fecha);
  end if;
  if coalesce(array_length(v_c, 1), 0) = 1 then
    update captura.documento_ingreso set estado = 'enlazado_factura', cargo_id = v_c[1], enlazado_en = now(), motivo = null where id = d.id;
    return 'enlazado_factura';
  end if;
  update captura.documento_ingreso set estado = 'pendiente_factura',
         motivo = case when coalesce(array_length(v_c, 1), 0) > 1 then 'Hay ' || array_length(v_c, 1) || ' cobros posibles: el administrador escoge.' else null end
   where id = d.id;
  return 'pendiente_factura';
end $$;
revoke all on function privado.fn_doc_ingreso_enlazar(bigint) from public, anon, authenticated;

create or replace function privado.fn_doc_ingreso_recruzar()
returns int language plpgsql security definer set search_path to ''
as $$
declare r record; n int := 0;
begin
  for r in select id from captura.documento_ingreso where anulado_en is null and estado in ('pendiente', 'pendiente_factura') order by id loop
    if privado.fn_doc_ingreso_enlazar(r.id) like 'enlazado%' then n := n + 1; end if;
  end loop;
  return n;
end $$;
revoke all on function privado.fn_doc_ingreso_recruzar() from public, anon, authenticated;

-- 4. RPC de la pantalla ------------------------------------------------------------------------
create or replace function public.pg_doc_ingreso_contexto()
returns jsonb language plpgsql security definer set search_path to ''
as $$
declare v_rol text := privado.fn_rol_actual(); v_ter bigint := (select tercero_id from maestros.usuario where user_id = auth.uid() and activo);
begin
  if not privado.fn_tiene_formulario('subir_ingreso') then raise exception 'Sin permiso' using errcode = 'insufficient_privilege'; end if;
  perform privado.fn_doc_ingreso_recruzar();
  return jsonb_build_object(
    'rol', v_rol,
    'dias_max', coalesce(privado.fn_parametro('doc_ingreso_dias_max'), 120),
    'tipos', (select jsonb_agg(jsonb_build_object('c', codigo, 'n', nombre) order by orden) from maestros.catalogo where lista = 'tipo_doc_ingreso' and activo),
    'sociedades', (select jsonb_agg(jsonb_build_object('id', e.id, 'codigo', e.codigo, 'nombre', t.nombre_mostrar) order by t.nombre_mostrar)
                     from maestros.entidad_propia e join maestros.tercero t on t.id = e.tercero_id
                    where e.activa and e.id in (select privado.fn_sociedades_usuario())),
    'cuentas', (select jsonb_agg(jsonb_build_object('id', c.id, 'entidad_id', c.entidad_propia_id, 'n', privado.fn_cuenta_nombre(c.id)) order by c.tipo, c.id)
                  from maestros.cuenta c
                 where c.tipo in ('ahorros', 'corriente', 'caja') and c.fecha_cierre is null
                   and c.entidad_propia_id in (select privado.fn_sociedades_usuario())),
    'mios', (select jsonb_agg(x order by (x->>'id')::bigint desc) from (
               select jsonb_build_object('id', d.id, 'tipo', d.tipo,
                        'tipo_n', (select nombre from maestros.catalogo where lista = 'tipo_doc_ingreso' and codigo = d.tipo),
                        'cliente', t.nombre_mostrar, 'contrato', k.codigo, 'soc', e.codigo, 'valor', d.valor, 'fecha', d.fecha, 'numero', d.numero,
                        'estado', case when d.anulado_en is not null then 'anulado' else d.estado end,
                        'estado_n', (select nombre from maestros.catalogo where lista = 'estado_doc_ingreso' and codigo = case when d.anulado_en is not null then 'anulado' else d.estado end),
                        'motivo', d.motivo, 'comprobante', vc.codigo, 'periodo', to_char(g.fecha_desde, 'YYYY-MM'), 'subido_en', d.created_at) x
                 from captura.documento_ingreso d
                 join maestros.tercero t on t.id = d.tercero_id join arriendos.contrato k on k.id = d.contrato_id
                 join maestros.entidad_propia e on e.id = d.entidad_propia_id
                 left join tesoreria.v_comprobante vc on vc.id = d.comprobante_id
                 left join arriendos.cargo g on g.id = d.cargo_id
                where d.entidad_propia_id in (select privado.fn_sociedades_usuario())
                  and (v_rol = 'admin' or d.subido_por_tercero_id = v_ter)
                order by d.id desc limit 40) z));
end $$;
revoke all on function public.pg_doc_ingreso_contexto() from public, anon;
grant execute on function public.pg_doc_ingreso_contexto() to authenticated;

create or replace function public.pg_doc_ingreso_contratos(p jsonb)
returns jsonb language plpgsql stable security definer set search_path to ''
as $$
declare v_ter bigint := (select id from maestros.tercero where codigo = p->>'tercero_codigo'); v_ent bigint := nullif(p->>'entidad_id','')::bigint;
begin
  if not privado.fn_tiene_formulario('subir_ingreso') then raise exception 'Sin permiso' using errcode = 'insufficient_privilege'; end if;
  if v_ent is not null and not privado.fn_sociedad_permitida(v_ent) then raise exception 'No tiene acceso a esa sociedad' using errcode = 'insufficient_privilege'; end if;
  return coalesce((select jsonb_agg(jsonb_build_object('id', k.id, 'codigo', k.codigo, 'entidad_id', k.entidad_propia_id, 'estado', k.estado,
            'inmueble', (select string_agg(i.codigo || ' · ' || i.direccion, ', ' order by i.codigo) from arriendos.contrato_inmueble ci join maestros.inmueble i on i.id = ci.inmueble_id where ci.contrato_id = k.id))
            order by (k.estado = 'vigente') desc, k.codigo)
     from arriendos.contrato k
    where k.id in (select p2.contrato_id from arriendos.contrato_parte p2 where p2.rol = 'arrendatario' and p2.tercero_id = v_ter
                   union select a.contrato_id from arriendos.acuerdo_pago a where a.pagador_tercero_id = v_ter)
      and k.entidad_propia_id in (select privado.fn_sociedades_usuario())
      and (v_ent is null or k.entidad_propia_id = v_ent)), '[]'::jsonb);
end $$;
revoke all on function public.pg_doc_ingreso_contratos(jsonb) from public, anon;
grant execute on function public.pg_doc_ingreso_contratos(jsonb) to authenticated;

create or replace function public.pg_doc_ingreso_subir(p jsonb)
returns jsonb language plpgsql security definer set search_path to ''
as $$
declare v_ter bigint := (select tercero_id from maestros.usuario where user_id = auth.uid() and activo);
        k arriendos.contrato; v_cli bigint := (select id from maestros.tercero where codigo = p->>'tercero_codigo');
        v_fecha date := nullif(p->>'fecha','')::date; v_bytes bytea; v_sha text; v_id bigint; v_est text; v_max int; v_cta bigint := nullif(p->>'cuenta_id','')::bigint;
        r jsonb;
begin
  if not privado.fn_tiene_formulario('subir_ingreso') then raise exception 'Sin permiso' using errcode = 'insufficient_privilege'; end if;
  if not exists (select 1 from maestros.catalogo where lista = 'tipo_doc_ingreso' and activo and codigo = p->>'tipo') then raise exception 'Escoja qué documento es.'; end if;
  if v_cli is null then raise exception 'Escoja el cliente.'; end if;
  select * into k from arriendos.contrato where id = nullif(p->>'contrato_id','')::bigint;
  if not found then raise exception 'Escoja el contrato.'; end if;
  if not privado.fn_sociedad_permitida(k.entidad_propia_id) then raise exception 'No tiene acceso a esa sociedad' using errcode = 'insufficient_privilege'; end if;
  if not exists (select 1 from arriendos.contrato_parte p2 where p2.contrato_id = k.id and p2.rol = 'arrendatario' and p2.tercero_id = v_cli)
     and not exists (select 1 from arriendos.acuerdo_pago a where a.contrato_id = k.id and a.pagador_tercero_id = v_cli) then
    raise exception 'Ese contrato no es de ese cliente.'; end if;
  if coalesce((p->>'valor')::bigint, 0) <= 0 then raise exception 'Escriba el valor total del documento.'; end if;
  v_max := coalesce(privado.fn_parametro('doc_ingreso_dias_max'), 120)::int;
  if v_fecha is null or v_fecha > current_date then raise exception 'La fecha no puede estar vacía ni ser futura.'; end if;
  if v_fecha < current_date - v_max then raise exception 'El documento tiene más de % días: avísele al administrador.', v_max; end if;
  if p->>'tipo' = 'factura_venta' and nullif(trim(p->>'numero'), '') is null then raise exception 'Escriba el número de la factura.'; end if;
  if v_cta is not null and not exists (select 1 from maestros.cuenta c where c.id = v_cta and c.entidad_propia_id = k.entidad_propia_id) then
    raise exception 'Esa cuenta no es de la empresa del contrato.'; end if;
  if p->'archivo'->>'mime' not in ('image/jpeg', 'image/png', 'application/pdf') then raise exception 'Adjunte una foto (JPG o PNG) o un PDF.'; end if;
  v_bytes := decode(p->'archivo'->>'base64', 'base64');
  if v_bytes is null or length(v_bytes) = 0 then raise exception 'El archivo está vacío.'; end if;
  if length(v_bytes) > 8 * 1024 * 1024 then raise exception 'El archivo supera 8 MB.'; end if;
  v_sha := encode(extensions.digest(v_bytes, 'sha256'), 'hex');
  select d.id into v_id from captura.documento_ingreso d where d.contrato_id = k.id and d.sha256 = v_sha and d.anulado_en is null;
  if v_id is not null then raise exception 'Ese archivo ya se subió (documento n.º %).', v_id; end if;

  insert into captura.documento_ingreso (tipo, entidad_propia_id, tercero_id, contrato_id, numero, valor, fecha, cuenta_id, descripcion,
                                         nombre_archivo, mime, sha256, subido_por_tercero_id)
  values (p->>'tipo', k.entidad_propia_id, v_cli, k.id, nullif(trim(p->>'numero'), ''), (p->>'valor')::bigint, v_fecha, v_cta,
          nullif(trim(p->>'descripcion'), ''), p->'archivo'->>'nombre', p->'archivo'->>'mime', v_sha, v_ter)
  returning id into v_id;
  insert into captura.documento_ingreso_archivo (documento_id, contenido) values (v_id, v_bytes);
  v_est := privado.fn_doc_ingreso_enlazar(v_id);

  select jsonb_build_object('id', d.id, 'estado', d.estado,
           'estado_n', (select nombre from maestros.catalogo where lista = 'estado_doc_ingreso' and codigo = d.estado),
           'comprobante', vc.codigo, 'periodo', to_char(g.fecha_desde, 'YYYY-MM'), 'motivo', d.motivo) into r
    from captura.documento_ingreso d left join tesoreria.v_comprobante vc on vc.id = d.comprobante_id left join arriendos.cargo g on g.id = d.cargo_id
   where d.id = v_id;
  return r;
end $$;
revoke all on function public.pg_doc_ingreso_subir(jsonb) from public, anon;
grant execute on function public.pg_doc_ingreso_subir(jsonb) to authenticated;

create or replace function public.pg_doc_ingreso_archivo(p_id bigint)
returns jsonb language plpgsql stable security definer set search_path to ''
as $$
declare r jsonb;
begin
  if not privado.fn_tiene_formulario('subir_ingreso') then raise exception 'Sin permiso' using errcode = 'insufficient_privilege'; end if;
  select jsonb_build_object('mime', d.mime, 'nombre', d.nombre_archivo, 'base64', encode(a.contenido, 'base64')) into r
    from captura.documento_ingreso d join captura.documento_ingreso_archivo a on a.documento_id = d.id
   where d.id = p_id and d.entidad_propia_id in (select privado.fn_sociedades_usuario())
     and (privado.fn_rol_actual() = 'admin' or d.subido_por_tercero_id = (select tercero_id from maestros.usuario where user_id = auth.uid() and activo));
  if r is null then raise exception 'Documento no encontrado.'; end if;
  return r;
end $$;
revoke all on function public.pg_doc_ingreso_archivo(bigint) from public, anon;
grant execute on function public.pg_doc_ingreso_archivo(bigint) to authenticated;

create or replace function public.pg_doc_ingreso_anular(p_id bigint, p_motivo text)
returns jsonb language plpgsql security definer set search_path to ''
as $$
begin
  if coalesce(privado.fn_rol_actual(), '') <> 'admin' then raise exception 'Solo el administrador anula documentos.'; end if;
  if length(trim(coalesce(p_motivo, ''))) < 5 then raise exception 'Escriba el motivo de la anulación.'; end if;
  update captura.documento_ingreso set anulado_en = now(), motivo_anulacion = trim(p_motivo)
   where id = p_id and anulado_en is null and estado not in ('enlazado');
  if not found then raise exception 'No se puede anular: no existe, ya está anulado o ya es soporte de un comprobante (ese soporte es inmutable).'; end if;
  return jsonb_build_object('ok', true);
end $$;
revoke all on function public.pg_doc_ingreso_anular(bigint, text) from public, anon;
grant execute on function public.pg_doc_ingreso_anular(bigint, text) to authenticated;

insert into supabase_migrations.schema_migrations (version, name, statements)
values ('20261208272000', '0112_subir_documento_ingreso', array['ver /mnt/project-files/ingresos_esquema/0112/0112_subir_documento_ingreso.sql']);

commit;

-- ===================== REVERSIÓN (solo si hiciera falta; no ejecutar con lo anterior) =====================
-- begin;
-- drop function if exists public.pg_doc_ingreso_anular(bigint, text), public.pg_doc_ingreso_archivo(bigint), public.pg_doc_ingreso_subir(jsonb),
--   public.pg_doc_ingreso_contratos(jsonb), public.pg_doc_ingreso_contexto(), privado.fn_doc_ingreso_recruzar(), privado.fn_doc_ingreso_enlazar(bigint);
-- -- Las tablas solo se quitan si están vacías (los soportes ya unidos a un CI quedan en tesoreria.comprobante_soporte):
-- drop table if exists captura.documento_ingreso_archivo; drop table if exists captura.documento_ingreso;
-- update maestros.catalogo set activo = false where (lista = 'formulario_app' and codigo = 'subir_ingreso') or lista in ('tipo_doc_ingreso', 'estado_doc_ingreso');
-- delete from supabase_migrations.schema_migrations where version = '20261208272000';
-- commit;
