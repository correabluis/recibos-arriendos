-- =====================================================================
-- 0017f Contexto de trabajo: obras de cada empresa y logo de la empresa (correr después de 0017a)
-- 1) Reemplaza public.pg_mi_contexto() para que, además de las sociedades, devuelva
-- las obras que el usuario puede ver con la empresa a la que pertenecen (obras.obra.entidad_propia_id).
-- Con eso las pantallas de Obras (Proyectos, Presupuestos, Cotizaciones, Cortes) muestran
-- solo las obras de la empresa escogida arriba.
-- 2) Nueva public.pg_logo_empresa(p_id): logo guardado en maestros.entidad_propia.logo (el mismo de los PDF),
--    para mostrarlo arriba junto a la empresa escogida. Solo de empresas que el usuario puede ver.
-- No cambia tablas ni otras funciones.
--   admin            : todas las obras
--   encargado (obra) : solo las obras a su cargo (privado.fn_obras_del_usuario)
--   demás roles      : obras de sus sociedades (privado.fn_sociedades_usuario)
-- =====================================================================
begin;

create or replace function public.pg_mi_contexto()
returns jsonb
language plpgsql
stable security definer
set search_path to ''
as $function$
declare u record;
begin
  select x.rol, t.nombre_mostrar into u
    from maestros.usuario x join maestros.tercero t on t.id = x.tercero_id
   where x.user_id = auth.uid() and x.activo;
  if u.rol is null then raise exception 'Sin permiso' using errcode = 'insufficient_privilege'; end if;
  return jsonb_build_object(
    'rol', u.rol,
    'usuario', u.nombre_mostrar,
    'consolidado', u.rol = 'admin',   -- Consolidado: solo consulta, solo admin
    'sociedades', coalesce((
      select jsonb_agg(jsonb_build_object('id', e.id, 'codigo', e.codigo, 'nombre', t.nombre_mostrar) order by e.id)
        from maestros.entidad_propia e join maestros.tercero t on t.id = e.tercero_id
       where e.activa and e.anulado_en is null and e.id in (select privado.fn_sociedades_usuario())), '[]'::jsonb),
    'obras', coalesce((
      select jsonb_agg(jsonb_build_object('id', o.id, 'codigo', o.codigo, 'nombre', o.nombre_interno,
                                          'entidad_id', o.entidad_propia_id, 'estado', o.estado, 'inmueble', i.codigo)
                       order by o.numero)
        from obras.obra o left join maestros.inmueble i on i.id = o.inmueble_id
       where u.rol = 'admin'
          or (u.rol = 'obra' and o.id in (select privado.fn_obras_del_usuario()))
          or (u.rol <> 'obra' and o.entidad_propia_id in (select privado.fn_sociedades_usuario()))), '[]'::jsonb));
end $function$;

revoke all on function public.pg_mi_contexto() from public, anon;
grant execute on function public.pg_mi_contexto() to authenticated;

create or replace function public.pg_logo_empresa(p_id bigint)
returns jsonb
language sql
stable security definer
set search_path to ''
as $function$
  select jsonb_build_object('mime', coalesce(e.logo_mime, 'image/jpeg'),
                            'b64', replace(encode(e.logo, 'base64'), E'\n', ''))
    from maestros.entidad_propia e
   where e.id = p_id and e.logo is not null
     and e.id in (select privado.fn_sociedades_usuario());
$function$;

revoke all on function public.pg_logo_empresa(bigint) from public, anon;
grant execute on function public.pg_logo_empresa(bigint) to authenticated;

insert into supabase_migrations.schema_migrations (version, name, statements)
values ('20261207060000', 'app_contexto_obras_logo_0017f',
        array['ver /mnt/project-files/fase2_arriendos/pantallas/sql/0017f_contexto_obras.sql'])
on conflict (version) do nothing;

commit;
-- FIN 0017f (si ve esta línea en el editor, el archivo está completo)
