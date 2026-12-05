-- Anticipos de contratos de obra (decisión de Luis, 2026-12-05).
--  * Un anticipo es una cuenta por pagar tipo «anticipo_obra» del contrato: se paga en Pagos con CE normal y no es costo de la obra.
--  * Un contrato puede tener varios anticipos: el saldo pendiente es una cuenta corriente (pagado − descontado).
--  * El descuento (amortización) se hace al pagar el corte, después de decidir la retención: todo lo que alcance hasta agotar el anticipo.
--    Queda como comprobante de ajuste (AJ) con cruce sobre la cuenta del corte. Si el anticipo cubre todo, no hay giro.

-- 1. Tipo de cuenta por pagar
alter table tesoreria.cuenta_por_pagar drop constraint cuenta_por_pagar_tipo_check;
alter table tesoreria.cuenta_por_pagar add constraint cuenta_por_pagar_tipo_check check (tipo = any (array[
  'factura','cuenta_cobro','corte_obra','documento_soporte','consumidor_final','reembolso','devolucion_garantia','historico','nomina','anticipo_obra']));

alter table tesoreria.cuenta_por_pagar drop constraint cxp_obra_coherente;
alter table tesoreria.cuenta_por_pagar add constraint cxp_obra_coherente check (
      ((tipo = 'corte_obra') = (corte_id is not null))
  and ((tipo in ('devolucion_garantia','anticipo_obra')) = (contrato_obra_id is not null))
  and ((retencion_garantia = 0) or (tipo = 'corte_obra'))
  and ((tipo not in ('devolucion_garantia','anticipo_obra')) or (iva = 0 and retefuente = 0 and reteica = 0 and reteiva = 0)));

alter table tesoreria.cuenta_por_pagar drop constraint cxp_reembolso_coherente;
alter table tesoreria.cuenta_por_pagar add constraint cxp_reembolso_coherente check (
      ((tipo = 'reembolso') = (origen_linea_id is not null))
  and ((tipo in ('reembolso','devolucion_garantia','anticipo_obra')) = (tipo_gasto_id is null))
  and ((tipo <> 'reembolso') or (obra_id is null and negocio_id is null and iva = 0 and retefuente = 0 and reteica = 0 and reteiva = 0)));

-- 2. El descuento queda ligado a su comprobante de ajuste (si se anula el AJ, el descuento deja de contar)
alter table obras.aplicacion_pago add column if not exists comprobante_id bigint references tesoreria.comprobante(id);

-- 3. Validación del anticipo y bloqueo de retenciones cuando ya hubo descuento
create or replace function privado.fn_cxp_valida_obra()
 returns trigger language plpgsql set search_path to ''
as $function$
declare v_con obras.contrato_obra%rowtype; v_cor obras.corte%rowtype; v_ver bigint; v_sub bigint; v_saldo bigint;
begin
  if tg_op = 'UPDATE' then
    if (new.corte_id, new.contrato_obra_id) is distinct from (old.corte_id, old.contrato_obra_id)
       and coalesce(current_setting('obras.reclasificar_anticipo', true), '') <> old.id::text then
      raise exception 'No se cambia el corte ni el contrato de una cuenta por pagar';
    end if;
    if new.retencion_garantia is distinct from old.retencion_garantia then
      raise exception 'La retención en garantía la calcula la base: no se edita';
    end if;
    -- Ya se descontó anticipo (cruce vigente): las retenciones no se cambian sin anular antes ese descuento
    if (new.retefuente, new.reteica, new.reteiva) is distinct from (old.retefuente, old.reteica, old.reteiva)
       and exists (select 1 from tesoreria.cruce z join tesoreria.comprobante c on c.id = z.comprobante_id
                    where z.cuenta_por_pagar_id = old.id and c.estado = 'emitido') then
      raise exception 'La cuenta por pagar % ya tiene un descuento o cruce: anúlelo antes de cambiar la retención', old.id;
    end if;
  end if;

  if new.tipo = 'corte_obra' then
    select * into v_cor from obras.corte where id = new.corte_id;
    select * into v_con from obras.contrato_obra where id = v_cor.contrato_obra_id;
    if tg_op = 'INSERT' then
      v_ver := privado.fn_ultima_version(v_cor.id);
      if v_cor.estado <> 'vigente' or privado.fn_estado_version(v_ver) not in ('aceptado', 'historico') then
        raise exception 'Un corte solo se causa cuando el contratista lo acepta';
      end if;
      v_sub := (privado.fn_total_version(v_ver)->>'subtotal')::bigint;
      if new.subtotal <> v_sub or new.retencion_garantia <> (privado.fn_total_version(v_ver)->>'garantia')::bigint
         or new.tercero_id <> v_con.tercero_id or new.obra_id is distinct from v_con.obra_id then
        raise exception 'Los valores no coinciden con la versión aceptada del corte';
      end if;
    else
      if new.subtotal <> old.subtotal then
        raise exception 'El valor de un corte no se edita: se corrige con una nueva versión';
      end if;
      if new.estado = 'anulada' and old.estado = 'vigente' and v_cor.estado = 'vigente' then
        raise exception 'Para anular la cuenta de un corte, anule el corte (obras.fn_anular_corte)';
      end if;
    end if;
  elsif new.tipo = 'devolucion_garantia' then
    select * into v_con from obras.contrato_obra where id = new.contrato_obra_id;
    if new.tercero_id <> v_con.tercero_id or new.obra_id is distinct from v_con.obra_id then
      raise exception 'La devolución de garantía va al contratista y a la obra del contrato';
    end if;
    if new.estado = 'vigente' then
      perform pg_advisory_xact_lock(hashtext('garantia'), new.contrato_obra_id::int);
      v_saldo := privado.fn_saldo_garantia(new.contrato_obra_id, case when tg_op = 'UPDATE' then old.id end);
      if new.subtotal > v_saldo then
        raise exception 'La devolución (% COP) supera la garantía retenida pendiente (% COP)', new.subtotal, v_saldo;
      end if;
    end if;
  elsif new.tipo = 'anticipo_obra' then
    select * into v_con from obras.contrato_obra where id = new.contrato_obra_id;
    if new.tercero_id <> v_con.tercero_id or new.obra_id is distinct from v_con.obra_id then
      raise exception 'El anticipo va al contratista y a la obra del contrato';
    end if;
    if tg_op = 'INSERT' and v_con.estado <> 'vigente' then
      raise exception 'Solo se dan anticipos a contratos vigentes';
    end if;
    if tg_op = 'UPDATE' and new.estado = 'anulada' and old.estado = 'vigente'
       and privado.fn_anticipo_disponible(new.contrato_obra_id) - least(old.subtotal, coalesce((select pagado from tesoreria.v_cuenta_por_pagar where id = old.id), 0)) < 0 then
      raise exception 'Ese anticipo ya se descontó en cortes: anule primero los descuentos';
    end if;
  end if;
  return new;
end $function$;

-- 4. Saldo de anticipo por descontar de un contrato: anticipos pagados − descuentos vigentes
create or replace function privado.fn_anticipo_disponible(p_contrato bigint)
 returns bigint language sql stable security definer set search_path to ''
as $function$
  select (coalesce((select sum(least(a.valor, greatest(v.pagado, 0)))
                      from obras.aplicacion_pago a join tesoreria.v_cuenta_por_pagar v on v.id = a.cuenta_por_pagar_id
                     where a.contrato_obra_id = p_contrato and a.concepto = 'anticipo'), 0)
        - coalesce((select sum(a.valor) from obras.aplicacion_pago a left join tesoreria.comprobante c on c.id = a.comprobante_id
                     where a.contrato_obra_id = p_contrato and a.concepto = 'amortizacion_anticipo'
                       and (a.comprobante_id is null or c.estado = 'emitido')), 0))::bigint
$function$;

-- 5. Al crear un anticipo, queda en la cuenta corriente de anticipos del contrato
create or replace function privado.tg_cxp_anticipo_aplicacion()
 returns trigger language plpgsql security definer set search_path to ''
as $function$
begin
  if new.tipo = 'anticipo_obra' then
    insert into obras.aplicacion_pago (contrato_obra_id, cuenta_por_pagar_id, concepto, valor, observacion)
    values (new.contrato_obra_id, new.id, 'anticipo', new.subtotal, new.descripcion);
  end if;
  return null;
end $function$;
drop trigger if exists trg_cxp_anticipo_aplicacion on tesoreria.cuenta_por_pagar;
create trigger trg_cxp_anticipo_aplicacion after insert on tesoreria.cuenta_por_pagar
  for each row execute function privado.tg_cxp_anticipo_aplicacion();

-- 6. Saldo del contrato: anticipos solo cuando están pagados; descuentos solo los vigentes
create or replace view obras.v_saldo_contrato_obra as
 select co.id as contrato_obra_id, vc.codigo as contrato, vc.contratista, co.estado,
    coalesce(c.ejecutado, 0::numeric) as ejecutado,
    coalesce(a.anticipos, 0::numeric) as anticipos_entregados,
    coalesce(a.amortizado, 0::numeric) as anticipos_amortizados,
    coalesce(a.anticipos, 0::numeric) - coalesce(a.amortizado, 0::numeric) as anticipo_por_amortizar,
    coalesce(a.descuentos, 0::numeric) as descuentos,
    coalesce(a.retencion, 0::numeric) as retencion_fuente,
    coalesce(a.pagado_cortes, 0::numeric) as pagado_cortes,
    coalesce(c.ejecutado, 0::numeric) - coalesce(a.amortizado, 0::numeric) - coalesce(a.descuentos, 0::numeric)
      - coalesce(a.retencion, 0::numeric) - coalesce(a.pagado_cortes, 0::numeric) as saldo_por_pagar
   from obras.contrato_obra co
   join obras.v_contrato_obra vc on vc.id = co.id
   left join (select k.contrato_obra_id, sum(vco.valor) as ejecutado
                from obras.v_corte vco join obras.corte k on k.id = vco.id
               where vco.estado = any (array['aceptado','historico'])
               group by k.contrato_obra_id) c on c.contrato_obra_id = co.id
   left join (select ap.contrato_obra_id,
                     sum(least(ap.valor, greatest(coalesce(v.pagado, 0), 0))) filter (where ap.concepto = 'anticipo') as anticipos,
                     sum(ap.valor) filter (where ap.concepto = 'amortizacion_anticipo' and (ap.comprobante_id is null or cm.estado = 'emitido')) as amortizado,
                     sum(ap.valor) filter (where ap.concepto = 'descuento') as descuentos,
                     sum(ap.valor) filter (where ap.concepto = 'retencion_fuente') as retencion,
                     sum(ap.valor) filter (where ap.concepto = 'pago_corte') as pagado_cortes
                from obras.aplicacion_pago ap
                left join tesoreria.v_cuenta_por_pagar v on v.id = ap.cuenta_por_pagar_id and ap.concepto = 'anticipo'
                left join tesoreria.comprobante cm on cm.id = ap.comprobante_id
               group by ap.contrato_obra_id) a on a.contrato_obra_id = co.id;

-- 7. Los anticipos no son costo de la obra (el costo entra con las líneas de cada corte)
create or replace view tesoreria.v_cuenta_por_pagar_linea as
 select l.id, l.cuenta_por_pagar_id, x.numero, ep.codigo as sociedad, o.codigo as obra, l.orden, l.descripcion,
    c.codigo as capitulo, c.nombre as capitulo_nombre, l.presupuesto_item_id, l.base, l.impuesto, l.tarifa,
    coalesce(l.base_impuesto, l.base) as base_impuesto,
    privado.fn_cxpl_impuesto(l.base, l.base_impuesto, l.tarifa) as valor_impuesto,
    l.base + privado.fn_cxpl_impuesto(l.base, l.base_impuesto, l.tarifa) as total_linea,
    x.obra_id is not null and l.capitulo_id is null as por_clasificar
   from tesoreria.cuenta_por_pagar_linea l
   join tesoreria.cuenta_por_pagar x on x.id = l.cuenta_por_pagar_id
   join maestros.entidad_propia ep on ep.id = x.entidad_propia_id
   left join obras.obra o on o.id = x.obra_id
   left join obras.capitulo c on c.id = l.capitulo_id
  where x.estado = 'vigente' and x.tipo <> 'anticipo_obra';

-- 8. Dar un anticipo (Contratos de obra). Lo pueden dar quienes manejan contratos de obra; el pago lo hace Luis en Pagos.
create or replace function public.pg_anticipo_obra_dar(p jsonb)
 returns jsonb language plpgsql security definer set search_path to ''
as $function$
declare v_con obras.contrato_obra%rowtype; v_obra obras.obra%rowtype; v_cod text; v_n int; v_id bigint;
        v_valor bigint := nullif(regexp_replace(coalesce(p->>'valor',''), '\D', '', 'g'), '')::bigint;
        v_fecha date := coalesce(nullif(p->>'fecha','')::date, (now() at time zone 'America/Bogota')::date);
begin
  if not privado.fn_tiene_formulario('contratos_obra') then raise exception 'No tiene permiso para dar anticipos' using errcode = 'insufficient_privilege'; end if;
  select * into v_con from obras.contrato_obra where id = (p->>'contrato_obra_id')::bigint;
  if not found then raise exception 'Escoja el contrato'; end if;
  if privado.fn_rol_actual() <> 'admin' and not (v_con.obra_id = any(privado.fn_mis_obras())) then raise exception 'Solo puede dar anticipos en sus obras'; end if;
  if v_con.estado <> 'vigente' then raise exception 'Solo se dan anticipos a contratos vigentes'; end if;
  if v_valor is null or v_valor <= 0 then raise exception 'Escriba el valor del anticipo'; end if;
  if v_fecha > (now() at time zone 'America/Bogota')::date + 30 then raise exception 'Revise la fecha del anticipo'; end if;
  select * into v_obra from obras.obra where id = v_con.obra_id;
  select codigo into v_cod from obras.v_contrato_obra where id = v_con.id;
  perform pg_advisory_xact_lock(hashtext('anticipo_obra_numero'), v_con.id::int);
  v_n := 1 + (select count(*) from tesoreria.cuenta_por_pagar where contrato_obra_id = v_con.id and tipo = 'anticipo_obra');
  insert into tesoreria.cuenta_por_pagar (entidad_propia_id, tercero_id, tipo, numero, fecha_documento, subtotal, obra_id, inmueble_id,
                                          descripcion, contrato_obra_id, creado_por)
  values (v_obra.entidad_propia_id, v_con.tercero_id, 'anticipo_obra', v_cod || '-A' || lpad(v_n::text, 2, '0'), v_fecha, v_valor,
          v_obra.id, v_obra.inmueble_id,
          'Anticipo ' || v_n || ' del contrato ' || v_cod || ' · ' || coalesce(v_con.objeto, '') || coalesce(' · ' || nullif(trim(p->>'observacion'), ''), ''),
          v_con.id, auth.uid())
  returning id into v_id;
  -- Un anticipo no es ingreso del contratista: la retención se practica cuando se descuenta en cada corte.
  perform set_config('app.motivo_retencion', 'Anticipo de contrato de obra: la retención se practica al descontarlo en cada corte.', true);
  update tesoreria.cuenta_por_pagar set retencion_no_aplica = true, retencion_confirmada_en = now(), retencion_confirmada_por = auth.uid() where id = v_id;
  return jsonb_build_object('id', v_id, 'numero', v_cod || '-A' || lpad(v_n::text, 2, '0'), 'valor', v_valor,
                            'pendiente_antes', privado.fn_anticipo_disponible(v_con.id));
end $function$;
revoke all on function public.pg_anticipo_obra_dar(jsonb) from public, anon;
grant execute on function public.pg_anticipo_obra_dar(jsonb) to authenticated;

-- 9. Descuento del anticipo en la cuenta de un corte (comprobante de ajuste + cruce)
create or replace function privado.fn_amortizar_corte(p_cxp bigint, p_valor bigint, p_fecha date)
 returns bigint language plpgsql security definer set search_path to ''
as $function$
declare x tesoreria.cuenta_por_pagar%rowtype; v_con bigint; v_cod text; v_num smallint; v_comp bigint; v_disp bigint; v_saldo numeric;
begin
  select * into x from tesoreria.cuenta_por_pagar where id = p_cxp and estado = 'vigente' for update;
  if not found or x.tipo <> 'corte_obra' then raise exception 'El anticipo solo se descuenta de la cuenta de un corte de obra'; end if;
  select contrato_obra_id, numero into v_con, v_num from obras.corte where id = x.corte_id;
  perform pg_advisory_xact_lock(hashtext('anticipo_obra'), v_con::int);
  v_disp := privado.fn_anticipo_disponible(v_con);
  select saldo into v_saldo from tesoreria.v_cuenta_por_pagar where id = p_cxp;
  if p_valor is null or p_valor <= 0 then raise exception 'Valor del descuento no válido'; end if;
  if p_valor > v_disp then raise exception 'El descuento (% COP) supera el anticipo pendiente (% COP)', p_valor, v_disp; end if;
  if p_valor > v_saldo then raise exception 'El descuento (% COP) supera el saldo del corte (% COP)', p_valor, v_saldo; end if;
  select codigo into v_cod from obras.v_contrato_obra where id = v_con;
  insert into tesoreria.comprobante (tipo, entidad_propia_id, fecha_pago, tercero_id, medio_pago, observacion, origen, creado_por, es_prueba)
  values ('AJ', x.entidad_propia_id, coalesce(p_fecha, (now() at time zone 'America/Bogota')::date), x.tercero_id, 'ajuste',
          format('Descuento de anticipo en el corte %s del contrato %s: %s COP. Anticipo pendiente antes %s COP, después %s COP.',
                 v_num, v_cod, replace(to_char(p_valor, 'FM999,999,999,999'), ',', '.'),
                 replace(to_char(v_disp, 'FM999,999,999,999'), ',', '.'), replace(to_char(v_disp - p_valor, 'FM999,999,999,999'), ',', '.')),
          'amortizacion_anticipo', auth.uid(), false)
  returning id into v_comp;
  insert into tesoreria.cruce (comprobante_id, cuenta_por_pagar_id, valor) values (v_comp, p_cxp, p_valor);
  insert into obras.aplicacion_pago (contrato_obra_id, corte_id, concepto, valor, comprobante_id, observacion)
  values (v_con, x.corte_id, 'amortizacion_anticipo', p_valor, v_comp, 'Descontado al pagar el corte ' || v_num);
  return v_comp;
end $function$;
revoke all on function privado.fn_amortizar_corte(bigint, bigint, date) from public, anon, authenticated;

-- Cuánto se descuenta de una cuenta de corte: todo lo que alcance (después de la retención) hasta agotar el anticipo.
-- p_usado: lo que ya se descontó en este mismo pago por contrato (cuando se pagan varios cortes juntos sin grabar aún).
create or replace function privado.fn_amortizacion_sugerida(p_cxp bigint, p_neto numeric, p_usado jsonb default '{}'::jsonb)
 returns bigint language sql stable security definer set search_path to ''
as $function$
  select coalesce((select greatest(0, least(privado.fn_anticipo_disponible(k.contrato_obra_id) - coalesce((p_usado->>(k.contrato_obra_id::text))::bigint, 0), p_neto))::bigint
                     from tesoreria.cuenta_por_pagar x join obras.corte k on k.id = x.corte_id
                    where x.id = p_cxp and x.tipo = 'corte_obra'), 0)
$function$;

create or replace function privado.fn_contrato_de_cxp(p_cxp bigint)
 returns bigint language sql stable security definer set search_path to ''
as $function$ select k.contrato_obra_id from tesoreria.cuenta_por_pagar x join obras.corte k on k.id = x.corte_id where x.id = p_cxp $function$;
