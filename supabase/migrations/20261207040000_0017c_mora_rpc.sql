-- =====================================================================
-- 0017c Pantalla «Cartera y mora»: RPC para el app (correr después de 0017a y 0017b)
-- No modifica funciones existentes: envuelve arriendos.fn_proponer/aprobar/rechazar_mora.
--   * public.pg_mora_lista(p)     : cartera vencida por contrato + liquidaciones de mora (lee)
--   * public.pg_mora_liquidar(p)  : liquida la mora hasta una fecha (solo admin)
--   * public.pg_mora_decidir(p)   : aprueba (crea el cargo de intereses) o rechaza (solo admin)
-- p.sociedad = id de maestros.entidad_propia; null = Consolidado (solo admin, solo consulta).
-- =====================================================================
begin;

insert into maestros.catalogo (lista, codigo, nombre, orden)
values ('formulario_app', 'mora', 'Cartera y mora', 18)
on conflict do nothing;

create or replace function public.pg_mora_lista(p jsonb default '{}'::jsonb)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare v_soc bigint := nullif(p->>'sociedad', '')::bigint;
        v_hoy date := (now() at time zone 'America/Bogota')::date;
begin
  if not privado.fn_tiene_formulario('mora') then
    raise exception 'No tiene acceso a Cartera y mora' using errcode = 'insufficient_privilege';
  end if;
  if not privado.fn_sociedad_permitida(v_soc) then
    raise exception 'No tiene acceso a esa sociedad' using errcode = 'insufficient_privilege';
  end if;
  return jsonb_build_object(
    'hoy', v_hoy,
    'desde_minimo', (select min(x.vigente_desde) from tesoreria.parametro x where x.clave = 'tasa_usura_ea'),
    'usura', (select jsonb_agg(jsonb_build_object('mes', x.vigente_desde, 'ea', x.valor) order by x.vigente_desde desc)
                from (select * from tesoreria.parametro where clave = 'tasa_usura_ea' order by vigente_desde desc limit 3) x),
    'cartera', coalesce((
      select jsonb_agg(c order by (c->>'vencido')::numeric desc) from (
        select jsonb_build_object(
          'contrato_id', k.id, 'contrato', k.codigo, 'sociedad', e.codigo, 'sociedad_id', e.id,
          'arrendatario', (select t.nombre_mostrar from arriendos.contrato_parte cp join maestros.tercero t on t.id = cp.tercero_id
                            where cp.contrato_id = k.id and cp.rol = 'arrendatario' and (cp.fecha_hasta is null or cp.fecha_hasta >= v_hoy)
                            order by cp.principal desc nulls last limit 1),
          'situacion', k.situacion_cobro, 'calcula_mora', k.calcula_mora, 'tasa_pactada', k.tasa_mora_pactada_ea,
          'vivienda', exists (select 1 from arriendos.contrato_inmueble ci where ci.contrato_id = k.id and ci.destino = 'vivienda'),
          'pendiente', sum(v.pendiente),
          'vencido', coalesce(sum(v.pendiente) filter (where v.dias_mora > 0), 0),
          'dias_max', max(v.dias_mora),
          'r1_30', coalesce(sum(v.pendiente) filter (where v.rango = '1_30'), 0),
          'r31_90', coalesce(sum(v.pendiente) filter (where v.rango in ('31_60', '61_90')), 0),
          'r90', coalesce(sum(v.pendiente) filter (where v.rango = 'mas_90'), 0),
          'cargos', jsonb_agg(jsonb_build_object('cargo_id', v.cargo_id, 'tipo', v.tipo, 'periodo', v.periodo, 'vence_el', v.vence_el,
                                                 'total', v.total, 'pendiente', v.pendiente, 'dias', v.dias_mora, 'rango', v.rango)
                              order by v.vence_el)) c
        from arriendos.v_cartera_vencida v
        join arriendos.cargo g on g.id = v.cargo_id
        join arriendos.contrato k on k.id = v.contrato_id
        join maestros.entidad_propia e on e.id = g.entidad_propia_id
       where (v_soc is null or g.entidad_propia_id = v_soc)
         and g.entidad_propia_id in (select privado.fn_sociedades_usuario())
       group by k.id, e.id) q), '[]'::jsonb),
    'liquidaciones', coalesce((
      select jsonb_agg(l order by (l->>'estado') <> 'propuesta', l->>'hasta' desc, l->>'contrato') from (
        select jsonb_build_object(
          'id', m.id, 'estado', m.estado, 'contrato', k.codigo, 'contrato_id', k.id, 'sociedad', e.codigo, 'sociedad_id', e.id,
          'arrendatario', (select t.nombre_mostrar from arriendos.contrato_parte cp join maestros.tercero t on t.id = cp.tercero_id
                            where cp.contrato_id = k.id and cp.rol = 'arrendatario' and (cp.fecha_hasta is null or cp.fecha_hasta >= v_hoy)
                            order by cp.principal desc nulls last limit 1),
          'desde', m.desde, 'hasta', m.hasta, 'valor', m.valor, 'valor_aprobado', m.valor_aprobado, 'cargo_id', m.cargo_id,
          'tasa_pactada', k.tasa_mora_pactada_ea, 'motivo', m.motivo, 'decidido_en', m.aprobado_en,
          'decidido_por', (select t.nombre_mostrar from maestros.usuario u join maestros.tercero t on t.id = u.tercero_id where u.user_id = m.aprobado_por),
          'detalle', (select jsonb_agg(d || jsonb_build_object('periodo', g.periodo) order by d->>'vence_el')
                        from jsonb_array_elements(m.detalle) d left join arriendos.cargo g on g.id = (d->>'cargo_id')::bigint)) l
        from arriendos.mora_liquidacion m
        join arriendos.contrato k on k.id = m.contrato_id
        join maestros.entidad_propia e on e.id = m.entidad_propia_id
       where (v_soc is null or m.entidad_propia_id = v_soc)
         and m.entidad_propia_id in (select privado.fn_sociedades_usuario())) q), '[]'::jsonb));
end $$;

create or replace function public.pg_mora_liquidar(p jsonb default '{}'::jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_ayer date := (now() at time zone 'America/Bogota')::date - 1;
        v_hasta date := coalesce(nullif(p->>'hasta', '')::date, v_ayer);
        v_desde date := nullif(p->>'desde_inicial', '')::date;
        v_min date := (select min(x.vigente_desde) from tesoreria.parametro x where x.clave = 'tasa_usura_ea');
        v_n int;
begin
  if privado.fn_rol_actual() is distinct from 'admin' then
    raise exception 'Solo el administrador liquida mora' using errcode = 'insufficient_privilege';
  end if;
  if v_hasta > v_ayer then raise exception 'La mora se liquida hasta ayer como máximo (%)', to_char(v_ayer, 'DD/MM/YYYY'); end if;
  if v_desde is not null and (v_desde < v_min or v_desde > v_hasta) then
    raise exception 'La fecha inicial debe estar entre el % y el % (hay tasas de usura cargadas desde %)',
      to_char(v_min, 'DD/MM/YYYY'), to_char(v_hasta, 'DD/MM/YYYY'), to_char(v_min, 'MM/YYYY');
  end if;
  v_n := arriendos.fn_proponer_mora(v_hasta, v_desde);
  return jsonb_build_object('nuevas', v_n, 'hasta', v_hasta, 'desde_inicial', v_desde);
end $$;

create or replace function public.pg_mora_decidir(p jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_id bigint := (p->>'id')::bigint; v_acc text := p->>'accion'; v_motivo text := nullif(trim(p->>'motivo'), '');
        v_valor bigint := nullif(regexp_replace(coalesce(p->>'valor', ''), '\D', '', 'g'), '')::bigint;
        m record; v_cargo bigint;
begin
  if privado.fn_rol_actual() is distinct from 'admin' then
    raise exception 'Solo el administrador decide la mora' using errcode = 'insufficient_privilege';
  end if;
  select * into m from arriendos.mora_liquidacion where id = v_id;
  if m is null then raise exception 'No existe la liquidación %', v_id; end if;
  if not privado.fn_sociedad_permitida(m.entidad_propia_id) then
    raise exception 'No tiene acceso a esa sociedad' using errcode = 'insufficient_privilege';
  end if;
  if v_acc = 'aprobar' then
    v_cargo := arriendos.fn_aprobar_mora(v_id, v_valor, v_motivo);
    return jsonb_build_object('liquidacion', v_id, 'cargo_id', v_cargo,
                              'valor', (select valor_aprobado from arriendos.mora_liquidacion where id = v_id));
  elsif v_acc = 'rechazar' then
    if coalesce(length(v_motivo), 0) < 5 then raise exception 'Escriba el motivo (mínimo 5 letras)'; end if;
    perform arriendos.fn_rechazar_mora(v_id, v_motivo);
    return jsonb_build_object('liquidacion', v_id, 'rechazada', true);
  end if;
  raise exception 'Acción no válida: use aprobar o rechazar';
end $$;

revoke all on function public.pg_mora_lista(jsonb) from public, anon;
revoke all on function public.pg_mora_liquidar(jsonb) from public, anon;
revoke all on function public.pg_mora_decidir(jsonb) from public, anon;
grant execute on function public.pg_mora_lista(jsonb) to authenticated;
grant execute on function public.pg_mora_liquidar(jsonb) to authenticated;
grant execute on function public.pg_mora_decidir(jsonb) to authenticated;

insert into supabase_migrations.schema_migrations (version, name, statements)
values ('20261207040000', 'app_mora_rpc_0017c',
        array['ver /mnt/project-files/fase2_arriendos/pantallas/sql/0017c_mora_rpc.sql'])
on conflict (version) do nothing;

commit;
-- FIN 0017c (si ve esta línea en el editor, el archivo está completo)
