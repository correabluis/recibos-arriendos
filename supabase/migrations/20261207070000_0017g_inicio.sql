-- =====================================================================
-- 0017g Pantalla «Inicio»: cifras de la empresa escogida (correr después de 0017a-0017f)
-- public.pg_inicio(p{sociedad}) devuelve, solo lectura:
--   * ingresos   : recaudado este mes y el anterior, y los últimos 6 meses (comprobantes CI/HI emitidos, sin pruebas)
--   * contratos  : contratos vigentes de la empresa y canon mensual vigente
--   * cartera    : vencido por rangos, tomado de public.pg_mora_lista (misma cifra que «Cartera y mora»)
--   * por_pagar  : saldo, vencido y número de cuentas, tomado de public.pg_cxp_consulta (misma cifra que «Cuentas por pagar»)
--   * pendientes : reajustes por aprobar, mora por aprobar y alertas altas (solo admin)
-- Cada bloque sale solo si el usuario tiene acceso a esa pantalla (privado.fn_tiene_formulario).
-- No crea tablas ni cambia funciones existentes: reutiliza las de las pantallas para que las cifras sean las mismas.
-- =====================================================================
begin;

insert into maestros.catalogo (lista, codigo, nombre, orden)
select 'formulario_app', 'inicio', 'Inicio (cifras de la empresa)', 0
where not exists (select 1 from maestros.catalogo where lista = 'formulario_app' and codigo = 'inicio');

create or replace function public.pg_inicio(p jsonb default '{}'::jsonb)
returns jsonb
language plpgsql
stable security definer
set search_path to ''
as $function$
declare v_soc bigint := nullif(p->>'sociedad', '')::bigint;
        v_cod text;
        v_rol text := privado.fn_rol_actual();
        v_hoy date := (now() at time zone 'America/Bogota')::date;
        v_mes date := date_trunc('month', (now() at time zone 'America/Bogota'))::date;
        r jsonb := '{}'::jsonb; x jsonb;
begin
  if v_rol is null then raise exception 'Sin permiso' using errcode = 'insufficient_privilege'; end if;
  if not privado.fn_sociedad_permitida(v_soc) then
    raise exception 'No tiene acceso a esa sociedad' using errcode = 'insufficient_privilege';
  end if;
  select e.codigo into v_cod from maestros.entidad_propia e where e.id = v_soc;
  r := jsonb_build_object('hoy', v_hoy, 'mes', v_mes, 'sociedad', v_cod);

  -- Ingresos recaudados (comprobantes de ingreso emitidos; históricos HI incluidos para la serie)
  if privado.fn_tiene_formulario('consultar_ingresos') then
    r := r || jsonb_build_object('ingresos', (
      select jsonb_build_object(
        'mes', coalesce(sum(c.total_neto) filter (where c.fecha_pago >= v_mes), 0),
        'mes_n', count(*) filter (where c.fecha_pago >= v_mes),
        'anterior', coalesce(sum(c.total_neto) filter (where c.fecha_pago >= (v_mes - interval '1 month')::date and c.fecha_pago < v_mes), 0),
        'serie', (select jsonb_agg(jsonb_build_object('mes', m::date, 'valor',
                     coalesce((select sum(c2.total_neto) from tesoreria.v_comprobante c2
                                where c2.tipo in ('CI','HI') and c2.estado = 'emitido' and not c2.es_prueba
                                  and (v_cod is null or c2.titular = v_cod)
                                  and c2.fecha_pago >= m and c2.fecha_pago < m + interval '1 month'), 0)) order by m)
                    from generate_series((v_mes - interval '5 months')::date, v_mes, interval '1 month') m))
        from tesoreria.v_comprobante c
       where c.tipo in ('CI','HI') and c.estado = 'emitido' and not c.es_prueba
         and (v_cod is null or c.titular = v_cod)
         and c.fecha_pago >= (v_mes - interval '1 month')::date and c.fecha_pago <= v_hoy));

    r := r || jsonb_build_object('contratos', (
      select jsonb_build_object('vigentes', count(*), 'canon_mensual', coalesce(sum(cv.canon_total), 0))
        from arriendos.contrato k
        left join arriendos.v_contrato_canon_vigente cv on cv.contrato_id = k.id
       where k.estado = 'vigente'
         and (v_soc is null or coalesce(privado.fn_arrendador_entidad(k.id, v_hoy), k.entidad_propia_id) = v_soc)
         and coalesce(privado.fn_arrendador_entidad(k.id, v_hoy), k.entidad_propia_id) in (select privado.fn_sociedades_usuario())));
  end if;

  -- Cartera vencida: la misma de la pantalla «Cartera y mora»
  if privado.fn_tiene_formulario('mora') then
    x := public.pg_mora_lista(jsonb_build_object('sociedad', v_soc));
    r := r || jsonb_build_object('cartera', (
      select jsonb_build_object('vencido', coalesce(sum((c->>'vencido')::numeric), 0),
                                'r1_30', coalesce(sum((c->>'r1_30')::numeric), 0),
                                'r31_90', coalesce(sum((c->>'r31_90')::numeric), 0),
                                'r90', coalesce(sum((c->>'r90')::numeric), 0),
                                'contratos', count(*) filter (where (c->>'vencido')::numeric > 0))
        from jsonb_array_elements(coalesce(x->'cartera', '[]'::jsonb)) c));
    r := r || jsonb_build_object('mora_por_aprobar', (
      select jsonb_build_object('n', count(*), 'valor', coalesce(sum(m.valor), 0))
        from arriendos.mora_liquidacion m
       where m.estado = 'propuesta' and (v_soc is null or m.entidad_propia_id = v_soc)
         and m.entidad_propia_id in (select privado.fn_sociedades_usuario())));
  end if;

  -- Cuentas por pagar: las mismas de la pantalla «Cuentas por pagar»
  if privado.fn_tiene_formulario('cuentas_por_pagar') and v_rol in ('admin','obra') then
    x := public.pg_cxp_consulta(jsonb_build_object('entidad_id', v_soc));
    r := r || jsonb_build_object('por_pagar', (
      select jsonb_build_object('saldo', coalesce(sum((d->>'saldo')::numeric), 0),
                                'vencido', coalesce(sum((d->>'saldo')::numeric) filter (where (d->>'dias')::int > 0), 0),
                                'semana', coalesce(sum((d->>'saldo')::numeric) filter (where (d->>'dias')::int between -7 and 0), 0),
                                'n', count(*))
        from jsonb_array_elements(coalesce(x->'docs', '[]'::jsonb)) d));
  end if;

  if privado.fn_tiene_formulario('reajustes') then
    r := r || jsonb_build_object('reajustes_por_aprobar', (
      select count(*) from arriendos.reajuste a
       where a.estado = 'propuesto' and (v_soc is null or a.entidad_propia_id = v_soc)
         and a.entidad_propia_id in (select privado.fn_sociedades_usuario())));
  end if;

  if v_rol = 'admin' then
    r := r || jsonb_build_object('alertas', (
      select jsonb_build_object('alta', count(*) filter (where a.severidad = 'alta'), 'total', count(*)) from calidad.v_alerta a));
  end if;

  return r;
end $function$;

revoke all on function public.pg_inicio(jsonb) from public, anon;
grant execute on function public.pg_inicio(jsonb) to authenticated;

insert into supabase_migrations.schema_migrations (version, name, statements)
values ('20261207070000', 'app_inicio_0017g',
        array['ver /mnt/project-files/fase2_arriendos/pantallas/sql/0017g_inicio.sql'])
on conflict (version) do nothing;

commit;
-- FIN 0017g (si ve esta línea en el editor, el archivo está completo)
