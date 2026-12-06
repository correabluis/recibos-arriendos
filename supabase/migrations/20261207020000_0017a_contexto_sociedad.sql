-- =====================================================================
-- 0017a Contexto de trabajo (selector de sociedad arriba) — 1 de 2 para Reajustes
-- No modifica ninguna función ni tabla existente. Solo agrega:
--   * privado.fn_sociedades_usuario()  : sociedades que el usuario puede escoger
--   * privado.fn_sociedad_permitida(id): valida la sociedad escogida (null = Consolidado, solo admin)
--   * public.pg_mi_contexto()          : lo que el app necesita para pintar el selector
--   * formulario 'reajustes' en el catálogo (para asignarlo por usuario en «Usuarios»)
-- Una sola transacción: si algo falla no queda nada a medias.
-- =====================================================================
begin;

-- Sociedades del usuario: admin = todas; socio/contador = las de fn_entidades_visibles;
-- obra = las de sus obras; cualquiera = las asignadas en maestros.usuario_entidad;
-- recaudador sin asignación = todas (así trabaja hoy en Registrar ingreso).
create or replace function privado.fn_sociedades_usuario()
returns setof bigint language sql stable security definer set search_path = '' as $$
  with u as (select rol, tercero_id from maestros.usuario where user_id = auth.uid() and activo)
  select v from privado.fn_entidades_visibles() v
  union select x.entidad_propia_id from maestros.usuario_entidad x, u where x.tercero_id = u.tercero_id
  union select o.entidad_propia_id from obras.obra o, u
         where u.rol = 'obra' and o.id in (select privado.fn_obras_del_usuario()) and o.entidad_propia_id is not null
  union select e.id from maestros.entidad_propia e, u
         where u.rol = 'recaudador' and e.activa
           and not exists (select 1 from maestros.usuario_entidad x where x.tercero_id = u.tercero_id)
$$;

create or replace function privado.fn_sociedad_permitida(p_sociedad bigint)
returns boolean language sql stable security definer set search_path = '' as $$
  select case when p_sociedad is null then coalesce(privado.fn_rol_actual() = 'admin', false)
              else exists (select 1 from privado.fn_sociedades_usuario() s where s = p_sociedad) end
$$;

create or replace function public.pg_mi_contexto()
returns jsonb language plpgsql stable security definer set search_path = '' as $$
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
       where e.activa and e.anulado_en is null and e.id in (select privado.fn_sociedades_usuario())), '[]'::jsonb));
end $$;

revoke all on function privado.fn_sociedades_usuario() from public, anon, authenticated;
revoke all on function privado.fn_sociedad_permitida(bigint) from public, anon, authenticated;
revoke all on function public.pg_mi_contexto() from public, anon;
grant execute on function public.pg_mi_contexto() to authenticated;

insert into maestros.catalogo (lista, codigo, nombre, orden)
values ('formulario_app', 'reajustes', 'Reajustes de canon (IPC)', 17)
on conflict do nothing;

insert into supabase_migrations.schema_migrations (version, name, statements)
values ('20261207020000', 'app_contexto_sociedad_0017a',
        array['ver /mnt/project-files/fase2_arriendos/pantallas/sql/0017a_contexto_sociedad.sql'])
on conflict (version) do nothing;

commit;
-- FIN 0017a (si ve esta línea en el editor, el archivo está completo)
