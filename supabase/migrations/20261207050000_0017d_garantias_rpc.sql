-- =====================================================================
-- 0017d Pantalla «Garantías»: RPC para el app (correr después de 0017a)
-- Usa las tablas de Fase 2 (arriendos.garantia, garantia_movimiento); no modifica nada existente.
-- Las reglas siguen en el trigger privado.fn_garantia_reglas (vivienda sin depósito, saldo no negativo).
--   * public.pg_garantias_lista(p)       : contratos vigentes con sus garantías, codeudores y saldo de depósitos
--   * public.pg_garantia_registrar(p)    : nueva garantía (solo admin). Se corrige anulando y registrando otra.
--   * public.pg_garantia_movimiento(p)   : depósito recibido, aplicado a un cobro o devuelto (solo admin)
--       Fuente única: el depósito recibido se enlaza al comprobante de ingreso (concepto «deposito») donde ya se registró
--       la plata; solo los depósitos recibidos antes del sistema se registran sin comprobante, con explicación.
--   * public.pg_garantia_anular(p)       : anula una garantía o un movimiento con motivo (solo admin)
-- Los codeudores se leen de arriendos.contrato_parte (fuente única): aquí no se registran.
-- =====================================================================
begin;

insert into maestros.catalogo (lista, codigo, nombre, orden)
values ('formulario_app', 'garantias', 'Garantías de arriendo', 19)
on conflict do nothing;

create or replace function public.pg_garantias_lista(p jsonb default '{}'::jsonb)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare v_soc bigint := nullif(p->>'sociedad', '')::bigint;
        v_hoy date := (now() at time zone 'America/Bogota')::date;
begin
  if not privado.fn_tiene_formulario('garantias') then
    raise exception 'No tiene acceso a Garantías' using errcode = 'insufficient_privilege';
  end if;
  if not privado.fn_sociedad_permitida(v_soc) then
    raise exception 'No tiene acceso a esa sociedad' using errcode = 'insufficient_privilege';
  end if;
  return jsonb_build_object('hoy', v_hoy, 'contratos', coalesce((
    select jsonb_agg(c order by c->>'contrato') from (
      select jsonb_build_object(
        'contrato_id', k.id, 'contrato', k.codigo, 'sociedad', e.codigo, 'sociedad_id', e.id,
        'fecha_fin', k.fecha_fin, 'estado', k.estado,
        'vivienda', exists (select 1 from arriendos.contrato_inmueble ci where ci.contrato_id = k.id and ci.destino = 'vivienda'),
        'inmuebles', (select string_agg(i.codigo, ', ' order by i.codigo) from arriendos.contrato_inmueble ci join maestros.inmueble i on i.id = ci.inmueble_id where ci.contrato_id = k.id),
        'arrendatario', (select t.nombre_mostrar from arriendos.contrato_parte cp join maestros.tercero t on t.id = cp.tercero_id
                          where cp.contrato_id = k.id and cp.rol = 'arrendatario' and (cp.fecha_hasta is null or cp.fecha_hasta >= v_hoy)
                          order by cp.principal desc nulls last limit 1),
        'codeudores', coalesce((select jsonb_agg(t.nombre_mostrar order by t.nombre_mostrar) from arriendos.contrato_parte cp join maestros.tercero t on t.id = cp.tercero_id
                          where cp.contrato_id = k.id and cp.rol = 'codeudor' and (cp.fecha_hasta is null or cp.fecha_hasta >= v_hoy)), '[]'::jsonb),
        'garantias', coalesce((select jsonb_agg(jsonb_build_object(
            'id', g.id, 'tipo', g.tipo, 'numero', g.numero, 'valor', g.valor, 'desde', g.fecha_desde, 'hasta', g.fecha_hasta,
            'emisor', t.nombre_mostrar, 'documento_drive_id', g.documento_drive_id, 'observacion', g.observacion,
            'situacion', v.situacion, 'saldo', v.saldo_deposito,
            'movimientos', coalesce((select jsonb_agg(jsonb_build_object('id', m.id, 'fecha', m.fecha, 'tipo', m.tipo, 'valor', m.valor,
                                       'periodo', cg.periodo, 'observacion', m.observacion, 'comprobante', cp.tipo || '-' || cp.numero) order by m.fecha, m.id)
                                     from arriendos.garantia_movimiento m left join arriendos.cargo cg on cg.id = m.cargo_id
                                     left join tesoreria.comprobante_linea cl on cl.id = m.comprobante_linea_id
                                     left join tesoreria.comprobante cp on cp.id = cl.comprobante_id
                                    where m.garantia_id = g.id and m.anulado_en is null), '[]'::jsonb))
            order by g.fecha_desde desc)
          from arriendos.garantia g
          join arriendos.v_garantia_saldo v on v.garantia_id = g.id
          left join maestros.tercero t on t.id = g.tercero_id
         where g.contrato_id = k.id and g.anulado_en is null), '[]'::jsonb),
        -- Cobros pendientes, para aplicar un depósito (solo si el contrato tiene depósito)
        'pendientes', case when exists (select 1 from arriendos.garantia g where g.contrato_id = k.id and g.tipo = 'deposito_dinero' and g.anulado_en is null)
          then coalesce((select jsonb_agg(jsonb_build_object('cargo_id', a.cargo_id, 'tipo', a.tipo, 'periodo', a.periodo, 'pendiente', a.pendiente) order by a.periodo)
                           from arriendos.v_antiguedad_cartera a where a.contrato_id = k.id and a.pendiente > 0), '[]'::jsonb) end,
        -- Ingresos con concepto «deposito» de este contrato que aún no están enlazados a un depósito
        'ingresos_deposito', coalesce((select jsonb_agg(jsonb_build_object('linea_id', l.id, 'comprobante', c.tipo || '-' || c.numero, 'fecha', c.fecha_pago, 'valor', l.valor_bruto) order by c.fecha_pago)
                           from tesoreria.comprobante_linea l
                           join tesoreria.comprobante c on c.id = l.comprobante_id and c.estado = 'emitido' and not c.es_prueba
                           join tesoreria.concepto t on t.id = l.concepto_id and t.codigo = 'deposito'
                          where l.contrato_id = k.id
                            and not exists (select 1 from arriendos.garantia_movimiento m where m.comprobante_linea_id = l.id and m.anulado_en is null)), '[]'::jsonb)) c
      from arriendos.contrato k
      cross join lateral (select coalesce(privado.fn_arrendador_entidad(k.id, v_hoy), k.entidad_propia_id) as soc) s
      join maestros.entidad_propia e on e.id = s.soc
     where (k.estado = 'vigente' or exists (select 1 from arriendos.garantia g where g.contrato_id = k.id and g.anulado_en is null))
       and (v_soc is null or s.soc = v_soc)
       and s.soc in (select privado.fn_sociedades_usuario())) q), '[]'::jsonb));
end $$;

create or replace function public.pg_garantia_registrar(p jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_k bigint := (p->>'contrato_id')::bigint; v_tipo text := p->>'tipo'; v_ter bigint; v_id bigint;
        v_soc bigint;
begin
  if privado.fn_rol_actual() is distinct from 'admin' then
    raise exception 'Solo el administrador registra garantías' using errcode = 'insufficient_privilege';
  end if;
  if v_tipo = 'codeudor' then raise exception 'Los codeudores se registran como parte del contrato, no como garantía'; end if;
  if v_tipo = 'poliza' and (nullif(p->>'tercero_codigo', '') is null or nullif(trim(p->>'numero'), '') is null or nullif(p->>'hasta', '') is null) then
    raise exception 'La póliza necesita aseguradora, número y fecha de vencimiento';
  end if;
  v_soc := coalesce(privado.fn_arrendador_entidad(v_k, coalesce(nullif(p->>'desde', '')::date, current_date)),
                    (select entidad_propia_id from arriendos.contrato where id = v_k));
  if v_soc is null then raise exception 'No existe el contrato %', v_k; end if;
  if not privado.fn_sociedad_permitida(v_soc) then
    raise exception 'No tiene acceso a esa sociedad' using errcode = 'insufficient_privilege';
  end if;
  if nullif(p->>'tercero_codigo', '') is not null then
    select id into v_ter from maestros.tercero where codigo = p->>'tercero_codigo';
    if v_ter is null then raise exception 'No existe el tercero %', p->>'tercero_codigo'; end if;
  end if;
  insert into arriendos.garantia (contrato_id, entidad_propia_id, tipo, tercero_id, numero, valor, fecha_desde, fecha_hasta, documento_drive_id, observacion)
  values (v_k, v_soc, v_tipo, v_ter, nullif(trim(p->>'numero'), ''),
          nullif(regexp_replace(coalesce(p->>'valor', ''), '\D', '', 'g'), '')::bigint,
          (p->>'desde')::date, nullif(p->>'hasta', '')::date, nullif(trim(p->>'documento_drive_id'), ''), nullif(trim(p->>'observacion'), ''))
  returning id into v_id;
  return jsonb_build_object('garantia_id', v_id);
end $$;

create or replace function public.pg_garantia_movimiento(p jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_g bigint := (p->>'garantia_id')::bigint; g record; v_id bigint; v_cargo bigint := nullif(p->>'cargo_id', '')::bigint;
        v_val bigint := nullif(regexp_replace(coalesce(p->>'valor', ''), '\D', '', 'g'), '')::bigint;
        v_lin bigint := nullif(p->>'comprobante_linea_id', '')::bigint; v_obs text := nullif(trim(p->>'observacion'), '');
        v_fecha date := coalesce(nullif(p->>'fecha', '')::date, (now() at time zone 'America/Bogota')::date); l record;
begin
  if privado.fn_rol_actual() is distinct from 'admin' then
    raise exception 'Solo el administrador registra movimientos de depósito' using errcode = 'insufficient_privilege';
  end if;
  select * into g from arriendos.garantia where id = v_g and anulado_en is null;
  if g is null then raise exception 'No existe la garantía %', v_g; end if;
  if not privado.fn_sociedad_permitida(g.entidad_propia_id) then
    raise exception 'No tiene acceso a esa sociedad' using errcode = 'insufficient_privilege';
  end if;
  if p->>'tipo' = 'recibido' then
    if v_lin is not null then
      -- Fuente única: el valor y la fecha salen del comprobante de ingreso
      select l2.valor_bruto, c.fecha_pago, l2.contrato_id, t.codigo, c.estado, c.es_prueba into l
        from tesoreria.comprobante_linea l2 join tesoreria.comprobante c on c.id = l2.comprobante_id join tesoreria.concepto t on t.id = l2.concepto_id
       where l2.id = v_lin;
      if l is null or l.codigo <> 'deposito' or l.estado <> 'emitido' or l.es_prueba or l.contrato_id is distinct from g.contrato_id then
        raise exception 'Escoja un ingreso emitido con concepto Depósito de este contrato';
      end if;
      if exists (select 1 from arriendos.garantia_movimiento m where m.comprobante_linea_id = v_lin and m.anulado_en is null) then
        raise exception 'Ese ingreso ya está enlazado a un depósito';
      end if;
      v_val := l.valor_bruto; v_fecha := l.fecha_pago;
    elsif coalesce((p->>'historico')::boolean, false) then
      if coalesce(length(v_obs), 0) < 10 then raise exception 'Explique cuándo y cómo se recibió el depósito (antes de usar el sistema)'; end if;
    else
      raise exception 'Registre primero el ingreso con concepto Depósito y escójalo aquí (o marque que se recibió antes de usar el sistema)';
    end if;
  elsif p->>'tipo' = 'devuelto' and coalesce(length(v_obs), 0) < 5 then
    raise exception 'Escriba cómo se devolvió (transferencia, cheque, comprobante de egreso)';
  end if;
  if coalesce(v_val, 0) <= 0 then raise exception 'Escriba el valor'; end if;
  if p->>'tipo' = 'aplicado' then
    if not exists (select 1 from arriendos.cargo c join arriendos.contrato_inmueble ci on ci.id = c.contrato_inmueble_id
                    where c.id = v_cargo and ci.contrato_id = g.contrato_id and c.estado = 'vigente') then
      raise exception 'Escoja un cobro vigente de este contrato';
    end if;
    if v_val > coalesce((select a.pendiente from arriendos.v_antiguedad_cartera a where a.cargo_id = v_cargo), 0) then
      raise exception 'El valor supera lo pendiente de ese cobro';
    end if;
  else
    v_cargo := null;
  end if;
  insert into arriendos.garantia_movimiento (garantia_id, fecha, tipo, valor, cargo_id, comprobante_linea_id, observacion)
  values (v_g, v_fecha, p->>'tipo', v_val, v_cargo, case when p->>'tipo' = 'recibido' then v_lin end, v_obs)
  returning id into v_id;
  return jsonb_build_object('movimiento_id', v_id,
                            'saldo', (select saldo_deposito from arriendos.v_garantia_saldo where garantia_id = v_g));
end $$;

create or replace function public.pg_garantia_anular(p jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_g bigint := nullif(p->>'garantia_id', '')::bigint; v_m bigint := nullif(p->>'movimiento_id', '')::bigint;
        v_mot text := nullif(trim(p->>'motivo'), ''); v_soc bigint;
begin
  if privado.fn_rol_actual() is distinct from 'admin' then
    raise exception 'Solo el administrador anula garantías' using errcode = 'insufficient_privilege';
  end if;
  if coalesce(length(v_mot), 0) < 5 then raise exception 'Escriba el motivo (mínimo 5 letras)'; end if;
  if v_m is not null then
    select g.entidad_propia_id into v_soc from arriendos.garantia_movimiento m join arriendos.garantia g on g.id = m.garantia_id where m.id = v_m;
  else
    select entidad_propia_id into v_soc from arriendos.garantia where id = v_g;
  end if;
  if v_soc is null then raise exception 'No existe el registro'; end if;
  if not privado.fn_sociedad_permitida(v_soc) then
    raise exception 'No tiene acceso a esa sociedad' using errcode = 'insufficient_privilege';
  end if;
  if v_m is not null then
    update arriendos.garantia_movimiento set anulado_en = now(), anulado_por = auth.uid(), motivo_anulacion = v_mot
     where id = v_m and anulado_en is null;
  else
    if exists (select 1 from arriendos.v_garantia_saldo where garantia_id = v_g and saldo_deposito <> 0) then
      raise exception 'El depósito tiene saldo: devuélvalo o aplíquelo antes de anular la garantía';
    end if;
    update arriendos.garantia set anulado_en = now(), anulado_por = auth.uid(), motivo_anulacion = v_mot
     where id = v_g and anulado_en is null;
  end if;
  if not found then raise exception 'Ya estaba anulado'; end if;
  return jsonb_build_object('anulado', true);
end $$;

revoke all on function public.pg_garantias_lista(jsonb) from public, anon;
revoke all on function public.pg_garantia_registrar(jsonb) from public, anon;
revoke all on function public.pg_garantia_movimiento(jsonb) from public, anon;
revoke all on function public.pg_garantia_anular(jsonb) from public, anon;
grant execute on function public.pg_garantias_lista(jsonb) to authenticated;
grant execute on function public.pg_garantia_registrar(jsonb) to authenticated;
grant execute on function public.pg_garantia_movimiento(jsonb) to authenticated;
grant execute on function public.pg_garantia_anular(jsonb) to authenticated;

insert into supabase_migrations.schema_migrations (version, name, statements)
values ('20261207050000', 'app_garantias_rpc_0017d',
        array['ver /mnt/project-files/fase2_arriendos/pantallas/sql/0017d_garantias_rpc.sql'])
on conflict (version) do nothing;

commit;
-- FIN 0017d (si ve esta línea en el editor, el archivo está completo)
