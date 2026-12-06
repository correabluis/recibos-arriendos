-- =====================================================================
-- 0017b Pantalla «Reajustes»: RPC para el app — 2 de 2 (correr después de 0017a)
-- No modifica funciones existentes: envuelve arriendos.fn_proponer/aprobar/rechazar_reajuste.
--   * public.pg_reajustes_lista(p)   : lee (formulario 'reajustes' + sociedad permitida)
--   * public.pg_reajuste_decidir(p)  : aprueba o rechaza (solo admin, sociedad concreta)
--   * public.pg_reajustes_buscar(p)  : busca los próximos reajustes ya (solo admin; máx. 120 días)
-- p.sociedad = id de maestros.entidad_propia; null = Consolidado (solo admin, solo consulta).
-- =====================================================================
begin;

create or replace function public.pg_reajustes_lista(p jsonb default '{}'::jsonb)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare v_soc bigint := nullif(p->>'sociedad', '')::bigint;
        v_est text := coalesce(nullif(p->>'estado', ''), 'pendientes');
        v_hoy date := (now() at time zone 'America/Bogota')::date;
begin
  if not privado.fn_tiene_formulario('reajustes') then
    raise exception 'No tiene acceso a Reajustes' using errcode = 'insufficient_privilege';
  end if;
  if not privado.fn_sociedad_permitida(v_soc) then
    raise exception 'No tiene acceso a esa sociedad' using errcode = 'insufficient_privilege';
  end if;
  return jsonb_build_object(
    'hoy', v_hoy,
    'ipc', (select jsonb_agg(jsonb_build_object('anio', extract(year from x.vigente_desde)::int - 1, 'valor', x.valor) order by x.vigente_desde desc)
              from tesoreria.parametro x where x.clave = 'ipc_anual'),
    'reajustes', coalesce((
      select jsonb_agg(r order by r->>'fecha_aplica', r->>'contrato') from (
        select jsonb_build_object(
          'id', z.id, 'estado', z.estado, 'fecha_aplica', z.fecha_aplica,
          'contrato', k.codigo, 'contrato_id', k.id,
          'inmueble', i.codigo, 'direccion', i.direccion, 'destino', ci.destino,
          'sociedad', e.codigo, 'sociedad_id', e.id,
          'arrendatario', (select t.nombre_mostrar from arriendos.contrato_parte cp join maestros.tercero t on t.id = cp.tercero_id
                            where cp.contrato_id = k.id and cp.rol = 'arrendatario' and (cp.fecha_hasta is null or cp.fecha_hasta >= v_hoy)
                            order by cp.principal desc nulls last limit 1),
          'regla', z.regla, 'ipc', z.ipc, 'ipc_anio', z.ipc_anio, 'puntos', z.puntos, 'pct', z.pct_aplicado, 'redondeo', z.redondeo,
          'canon_anterior', z.canon_anterior,
          'canon_actual', (select cv.valor from arriendos.canon_vigencia cv where cv.contrato_inmueble_id = ci.id
                            and v_hoy <@ daterange(cv.fecha_desde, cv.fecha_hasta, '[]') limit 1),
          'canon_calculado', z.canon_calculado, 'canon_aprobado', z.canon_aprobado,
          'tope_vivienda', case when z.regla = 'ipc_tope_vivienda' and z.ipc is not null then floor(z.canon_anterior * (1 + z.ipc))::bigint end,
          'motivo', z.motivo, 'decidido_en', z.aprobado_en,
          'decidido_por', (select t.nombre_mostrar from maestros.usuario u join maestros.tercero t on t.id = u.tercero_id where u.user_id = z.aprobado_por),
          -- Vista previa de aprobación tardía: cánones ya causados desde la fecha del reajuste
          'causados_desde', (select count(*) from arriendos.cargo g where g.contrato_inmueble_id = ci.id and g.tipo = 'canon'
                              and g.estado = 'vigente' and g.fecha_desde >= z.fecha_aplica),
          'facturados_desde', (select count(*) from arriendos.cargo g where g.contrato_inmueble_id = ci.id and g.tipo = 'canon'
                              and g.estado = 'vigente' and g.fecha_desde >= z.fecha_aplica and g.factura_numero is not null),
          'requieren_nc', z.cargos_pendientes_nc) r
        from arriendos.reajuste z
        join arriendos.contrato_inmueble ci on ci.id = z.contrato_inmueble_id
        join arriendos.contrato k on k.id = ci.contrato_id
        join maestros.inmueble i on i.id = ci.inmueble_id
        join maestros.entidad_propia e on e.id = z.entidad_propia_id
       where (v_soc is null or z.entidad_propia_id = v_soc)
         and z.entidad_propia_id in (select privado.fn_sociedades_usuario())
         and case v_est when 'pendientes' then z.estado in ('propuesto', 'en_espera')
                        when 'todos' then true else z.estado = v_est end) q), '[]'::jsonb),
    -- Control: reajustes ya cargados vs. lo que daba la regla (hallazgos tipo C39 / C63)
    'revision', coalesce((
      select jsonb_agg(to_jsonb(v) || jsonb_build_object('diferencia', v.nuevo - v.esperado_mil_abajo, 'sociedad', e.codigo) order by v.contrato)
        from arriendos.v_reajuste_revision v
        join arriendos.contrato k on k.codigo = v.contrato
        join maestros.entidad_propia e on e.id = k.entidad_propia_id
       where (v_soc is null or k.entidad_propia_id = v_soc)
         and k.entidad_propia_id in (select privado.fn_sociedades_usuario())), '[]'::jsonb));
end $$;

create or replace function public.pg_reajuste_decidir(p jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_id bigint := (p->>'id')::bigint; v_acc text := p->>'accion'; v_motivo text := nullif(trim(p->>'motivo'), '');
        v_canon bigint := nullif(regexp_replace(coalesce(p->>'canon', ''), '\D', '', 'g'), '')::bigint;
        z record; v_res jsonb;
begin
  if privado.fn_rol_actual() is distinct from 'admin' then
    raise exception 'Solo el administrador decide reajustes' using errcode = 'insufficient_privilege';
  end if;
  select * into z from arriendos.reajuste where id = v_id;
  if z is null then raise exception 'No existe el reajuste %', v_id; end if;
  if not privado.fn_sociedad_permitida(z.entidad_propia_id) then
    raise exception 'No tiene acceso a esa sociedad' using errcode = 'insufficient_privilege';
  end if;
  if v_acc = 'aprobar' then
    v_res := arriendos.fn_aprobar_reajuste(v_id, v_canon, v_motivo);
  elsif v_acc = 'rechazar' then
    if coalesce(length(v_motivo), 0) < 5 then raise exception 'Escriba el motivo del rechazo (mínimo 5 letras)'; end if;
    perform arriendos.fn_rechazar_reajuste(v_id, v_motivo);
    v_res := jsonb_build_object('reajuste', v_id, 'rechazado', true);
  else
    raise exception 'Acción no válida: use aprobar o rechazar';
  end if;
  return v_res;
end $$;

create or replace function public.pg_reajustes_buscar(p jsonb default '{}'::jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_dias int := least(greatest(coalesce(nullif(p->>'dias', '')::int, 45), 1), 120); v_n int;
begin
  if privado.fn_rol_actual() is distinct from 'admin' then
    raise exception 'Solo el administrador busca reajustes' using errcode = 'insufficient_privilege';
  end if;
  v_n := arriendos.fn_proponer_reajustes(v_dias);
  return jsonb_build_object('nuevos', v_n, 'dias', v_dias);
end $$;

revoke all on function public.pg_reajustes_lista(jsonb) from public, anon;
revoke all on function public.pg_reajuste_decidir(jsonb) from public, anon;
revoke all on function public.pg_reajustes_buscar(jsonb) from public, anon;
grant execute on function public.pg_reajustes_lista(jsonb) to authenticated;
grant execute on function public.pg_reajuste_decidir(jsonb) to authenticated;
grant execute on function public.pg_reajustes_buscar(jsonb) to authenticated;

insert into supabase_migrations.schema_migrations (version, name, statements)
values ('20261207030000', 'app_reajustes_rpc_0017b',
        array['ver /mnt/project-files/fase2_arriendos/pantallas/sql/0017b_reajustes_rpc.sql'])
on conflict (version) do nothing;

commit;
-- FIN 0017b (si ve esta línea en el editor, el archivo está completo)
