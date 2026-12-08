-- =====================================================================================
-- 0113  Buscador de clientes y proveedores con lista desplegable (Luis 2026-12-08)
-- «Recordar el nombre de todos los clientes es muy difícil»: la lista muestra, junto al nombre,
-- los contratos e inmuebles del cliente y los tipos de gasto del proveedor, y la búsqueda
-- funciona por nombre, NIT/cédula, contrato, inmueble, dirección o tipo de gasto.
-- Solo redefine dos funciones de lectura (mismos permisos y mismos campos de antes + campos nuevos).
-- Requiere 0111. Registro 20261208273000.
-- =====================================================================================
do $g$ begin
  if exists (select 1 from supabase_migrations.schema_migrations where version = '20261208273000') then
    raise exception '0113 ya está aplicado (registro 20261208273000).'; end if;
  if not exists (select 1 from supabase_migrations.schema_migrations where version = '20261208271000') then
    raise exception 'Primero aplique 0111 (registro 20261208271000).'; end if;
end $g$;

begin;

-- Clientes: cada uno con sus contratos (vigentes primero), inmuebles y empresas
create or replace function public.pg_clientes_buscar()
returns jsonb language plpgsql stable security definer set search_path to ''
as $$
declare r jsonb;
begin
  if not (privado.fn_tiene_formulario('clientes') or privado.fn_tiene_formulario('cuentas_por_cobrar') or privado.fn_tiene_formulario('subir_ingreso')) then
    raise exception 'Sin permiso' using errcode = 'insufficient_privilege'; end if;
  with x as (
    select p.tercero_id ter, p.contrato_id from arriendos.contrato_parte p where p.rol = 'arrendatario'
    union select a.pagador_tercero_id, a.contrato_id from arriendos.acuerdo_pago a where a.pagador_tercero_id is not null
  ), k as (
    select x.ter, k.id, k.codigo, k.entidad_propia_id,
           case when s.cartera_por_acuerdo then 'acuerdo' else k.estado end estado,
           case when s.cartera_por_acuerdo then lower(s.nombre) else k.estado end estado_n,
           (select string_agg(i.codigo || ' ' || i.direccion, ' / ' order by i.codigo)
              from arriendos.contrato_inmueble ci join maestros.inmueble i on i.id = ci.inmueble_id where ci.contrato_id = k.id) inm
      from x join arriendos.contrato k on k.id = x.contrato_id
      left join arriendos.situacion_cobro s on s.codigo = k.situacion_cobro
     where exists (select 1 from arriendos.cargo g join arriendos.contrato_inmueble ci on ci.id = g.contrato_inmueble_id
                    where ci.contrato_id = k.id and g.entidad_propia_id in (select privado.fn_sociedades_usuario()))
  )
  , c as (
    select t.codigo, t.nombre_mostrar nombre, t.num_doc doc, t.tipo_doc, t.dv,
           bool_or(k.estado in ('vigente', 'acuerdo')) vigente,
           jsonb_agg(distinct k.entidad_propia_id) ent,
           string_agg(k.codigo || coalesce(' · ' || k.inm, '') || case when k.estado = 'vigente' then '' else ' (' || k.estado_n || ')' end, ' | '
                      order by (k.estado in ('vigente', 'acuerdo')) desc, k.codigo) contratos
      from k join maestros.tercero t on t.id = k.ter
     group by t.id
  )
  select jsonb_agg(jsonb_build_object('codigo', c.codigo, 'nombre', c.nombre, 'doc', c.doc, 'tipo_doc', c.tipo_doc, 'dv', c.dv,
           'vigente', c.vigente, 'ent', c.ent, 'contratos', c.contratos) order by c.vigente desc, c.nombre)
    into r from c;
  return coalesce(r, '[]'::jsonb);
end $$;
revoke all on function public.pg_clientes_buscar() from public, anon;
grant execute on function public.pg_clientes_buscar() to authenticated;

-- Proveedores: con los tipos de gasto más frecuentes y las empresas a las que les facturan
create or replace function public.pg_proveedores_buscar()
returns jsonb language plpgsql stable security definer set search_path to ''
as $$
begin
  if not privado.fn_tiene_formulario('proveedores') then raise exception 'Sin permiso' using errcode = 'insufficient_privilege'; end if;
  return coalesce((
    with x as (
      select x.tercero_id, x.entidad_propia_id, x.tipo_gasto_id, x.fecha_documento
        from tesoreria.cuenta_por_pagar x
       where x.estado = 'vigente'
         and (x.entidad_propia_id in (select privado.fn_entidades_visibles()) or (privado.fn_rol_actual() = 'obra' and x.obra_id = any(privado.fn_mis_obras())))
    ), g as (
      select x.tercero_id, tg.nombre, count(*) n from x join tesoreria.tipo_gasto tg on tg.id = x.tipo_gasto_id group by 1, 2
    )
    select jsonb_agg(jsonb_build_object('codigo', t.codigo, 'nombre', t.nombre_mostrar, 'tipo_doc', t.tipo_doc, 'doc', t.num_doc, 'dv', t.dv,
             'ent', (select jsonb_agg(distinct x.entidad_propia_id) from x where x.tercero_id = t.id),
             'docs', (select count(*) from x where x.tercero_id = t.id),
             'ultimo', (select max(x.fecha_documento) from x where x.tercero_id = t.id),
             'gastos', (select string_agg(g.nombre, ', ' order by g.n desc, g.nombre) from (select * from g where g.tercero_id = t.id order by n desc limit 3) g))
           order by t.nombre_mostrar)
      from maestros.tercero t where exists (select 1 from x where x.tercero_id = t.id)), '[]'::jsonb);
end $$;
revoke all on function public.pg_proveedores_buscar() from public, anon;
grant execute on function public.pg_proveedores_buscar() to authenticated;

insert into supabase_migrations.schema_migrations (version, name, statements)
values ('20261208273000', '0113_buscador_terceros', array['ver /mnt/project-files/ingresos_esquema/0113/0113_buscador_terceros.sql']);

commit;
-- Reversión: volver a pegar pg_clientes_buscar de 0111 y pg_proveedores_buscar anterior (copia en LEEME_0113.md) y borrar el registro 20261208273000.
