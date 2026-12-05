-- Anticipos de obra en Pagos (2026-12-05): el descuento del anticipo se calcula después de la retención, al pagar el corte.
-- Se parchan pg_emitir, pg_preparar y pg_contexto sobre su texto vigente; cada reemplazo exige encontrar el texto exacto.
do $mig$
declare d text;
begin
  -- ---------- pg_emitir ----------
  d := pg_get_functiondef('public.pg_emitir'::regproc);
  if position($q$(p->>'valor')::bigint <= 0 then raise exception 'Escriba el valor pagado'; end if;$q$ in d) = 0 then raise exception 'pg_emitir: no se encontró la validación del valor'; end if;
  d := replace(d, $q$(p->>'valor')::bigint <= 0 then raise exception 'Escriba el valor pagado'; end if;$q$,
                  $q$(p->>'valor')::bigint < 0 then raise exception 'Escriba el valor pagado'; end if;$q$);
  if position('v_pago numeric; v_saldo numeric;' in d) = 0 then raise exception 'pg_emitir: no se encontró la declaración'; end if;
  d := replace(d, 'v_pago numeric; v_saldo numeric;',
                  'v_pago numeric; v_saldo numeric; v_amort bigint; v_usado jsonb := ''{}''::jsonb; v_amort_tot bigint := 0; v_k bigint; v_n int := 0;');
  if position($q$    v_pago := v_saldo - v_ret;
    v_suma := v_suma + v_pago;
    v_lineas := v_lineas || jsonb_build_object($q$ in d) = 0 then raise exception 'pg_emitir: no se encontró el cálculo del pago'; end if;
  d := replace(d, $q$    v_pago := v_saldo - v_ret;
    v_suma := v_suma + v_pago;
    v_lineas := v_lineas || jsonb_build_object($q$,
$q$    -- Anticipo de obra (2026-12-05): se descuenta todo lo que alcance después de la retención, hasta agotarlo.
    v_amort := privado.fn_amortizacion_sugerida(r.id, v_saldo - v_ret, v_usado);
    if v_amort > 0 then
      v_k := privado.fn_contrato_de_cxp(r.id);
      if not v_prueba then
        perform privado.fn_amortizar_corte(r.id, v_amort, coalesce(nullif(p->>'fecha_pago', '')::date, (now() at time zone 'America/Bogota')::date));
        select saldo into v_saldo from tesoreria.v_cuenta_por_pagar where id = r.id;
      else
        v_usado := jsonb_set(v_usado, array[v_k::text], to_jsonb(coalesce((v_usado->>(v_k::text))::bigint, 0) + v_amort));
        v_saldo := v_saldo - v_amort;
      end if;
      v_amort_tot := v_amort_tot + v_amort;
    end if;
    v_n := v_n + 1;
    v_pago := v_saldo - v_ret;
    v_suma := v_suma + v_pago;
    continue when v_pago = 0;
    v_lineas := v_lineas || jsonb_build_object($q$);
  if position('jsonb_array_length(v_lineas) <> array_length(v_ids, 1)' in d) = 0 then raise exception 'pg_emitir: no se encontró el conteo'; end if;
  d := replace(d, 'jsonb_array_length(v_lineas) <> array_length(v_ids, 1)', 'v_n <> array_length(v_ids, 1)');
  if position('  select * into v_ent from maestros.entidad_propia where id = v_entid;' in d) = 0 then raise exception 'pg_emitir: no se encontró la sociedad'; end if;
  d := replace(d, '  select * into v_ent from maestros.entidad_propia where id = v_entid;',
$q$  if v_suma = 0 then
    -- El anticipo cubrió todo: no hay giro ni CE; quedan el descuento (AJ) y la retención confirmada en la cuenta del corte.
    if v_amort_tot = 0 then raise exception 'No hay nada que pagar'; end if;
    for f in select * from jsonb_array_elements(v_faltan) loop
      insert into tesoreria.retencion_no_practicada (cuenta_por_pagar_id, es_prueba, concepto_retencion_id, base, tarifa, valor_debido, valor_retenido, motivo)
      values ((f->>'cxp')::bigint, v_prueba, (select id from tesoreria.concepto_retencion where codigo = f->>'concepto' order by vigente_desde desc limit 1),
        (f->>'base')::bigint, (f->>'tarifa')::numeric, (f->>'debido')::bigint, (f->>'retenido')::bigint,
        coalesce(nullif(current_setting('app.motivo_retencion', true), ''), 'Se descontó del anticipo con menos retención de la sugerida.'));
    end loop;
    return jsonb_build_object('id', null, 'codigo', null, 'es_prueba', v_prueba, 'amortizado', v_amort_tot, 'cruzado_total', true);
  end if;
  select * into v_ent from maestros.entidad_propia where id = v_entid;$q$);
  if position($q$'es_prueba', v_prueba);
end$q$ in d) = 0 then raise exception 'pg_emitir: no se encontró el retorno'; end if;
  d := replace(d, $q$'es_prueba', v_prueba);
end$q$, $q$'es_prueba', v_prueba, 'amortizado', v_amort_tot);
end$q$);
  execute d;

  -- ---------- pg_preparar ----------
  d := pg_get_functiondef('public.pg_preparar'::regproc);
  if position('v_ret bigint; v_conc text;' in d) = 0 then raise exception 'pg_preparar: no se encontró la declaración'; end if;
  d := replace(d, 'v_ret bigint; v_conc text;', 'v_ret bigint; v_conc text; v_amort bigint; v_usado jsonb := ''{}''::jsonb; v_k bigint; v_amort_tot bigint := 0;');
  if position('    v_suma := v_suma + r.saldo - v_ret;' in d) = 0 then raise exception 'pg_preparar: no se encontró la suma'; end if;
  d := replace(d, '    v_suma := v_suma + r.saldo - v_ret;',
$q$    v_amort := privado.fn_amortizacion_sugerida(r.id, r.saldo - v_ret, v_usado);
    if v_amort > 0 then
      v_k := privado.fn_contrato_de_cxp(r.id);
      v_usado := jsonb_set(v_usado, array[v_k::text], to_jsonb(coalesce((v_usado->>(v_k::text))::bigint, 0) + v_amort));
      v_amort_tot := v_amort_tot + v_amort;
    end if;
    v_suma := v_suma + r.saldo - v_ret - v_amort;$q$);
  if position($q$  if (p->>'valor')::bigint is distinct from v_suma::bigint then$q$ in d) = 0 then raise exception 'pg_preparar: no se encontró la validación del valor'; end if;
  d := replace(d, $q$  if (p->>'valor')::bigint is distinct from v_suma::bigint then$q$,
$q$  if v_suma <= 0 then raise exception 'El anticipo cubre todo el saldo: no hay nada que girar. Use «Descontar del anticipo».'; end if;
  if (p->>'valor')::bigint is distinct from v_suma::bigint then$q$);
  if position($q$return jsonb_build_object('id', v_id, 'valor', v_suma::bigint, 'es_prueba', v_prueba,$q$ in d) = 0 then raise exception 'pg_preparar: no se encontró el retorno'; end if;
  d := replace(d, $q$return jsonb_build_object('id', v_id, 'valor', v_suma::bigint, 'es_prueba', v_prueba,$q$,
                  $q$return jsonb_build_object('id', v_id, 'valor', v_suma::bigint, 'es_prueba', v_prueba, 'amortizado', v_amort_tot,$q$);
  execute d;

  -- ---------- pg_contexto: anticipo pendiente de cada corte ----------
  d := pg_get_functiondef('public.pg_contexto'::regproc);
  if position($q$'obra', v.obra,$q$ in d) = 0 then raise exception 'pg_contexto: no se encontró la obra'; end if;
  d := replace(d, $q$'obra', v.obra,$q$,
$q$'obra', v.obra,
             'anticipo', case when x.tipo = 'corte_obra' then (select jsonb_build_object('contrato_id', k.contrato_obra_id, 'contrato', vk.codigo,
                            'disponible', privado.fn_anticipo_disponible(k.contrato_obra_id))
                            from obras.corte k join obras.v_contrato_obra vk on vk.id = k.contrato_obra_id where k.id = x.corte_id) end,$q$);
  execute d;
end $mig$;
