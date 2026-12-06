-- =====================================================================
-- 0017h «Depósito de garantía» en Registrar ingreso (correr después de 0017e)
-- 1) El concepto «deposito» deja de pedir factura: el depósito no es ingreso del arrendador,
--    es un pasivo que se devuelve (no causa IVA ni se factura mientras no se aplique).
--    Su recibo sale con título y declaración propios (los lee la función recibo-ci de la base).
-- 2) Ley 820 de 2003, art. 16: en vivienda urbana no se pueden exigir depósitos en dinero.
--    Un trigger impide emitir un recibo de depósito para un contrato de vivienda.
-- El saldo del contrato no cambia: arriendos.v_cuenta_corriente solo suma líneas de concepto «canon».
-- =====================================================================
begin;

update tesoreria.concepto
   set lleva_factura = false,
       nombre = 'Depósito de garantía',
       titulo_comprobante = 'DEPÓSITO DE GARANTÍA',
       texto_declaracion = '{titular} declara haber recibido de {pagador} la suma de {valor} a título de depósito de garantía del contrato de arrendamiento. Esta suma no es pago de canon ni ingreso del arrendador: se conserva como garantía y se devolverá al terminar el contrato, descontadas las obligaciones pendientes según lo pactado.'
 where codigo = 'deposito';

create or replace function privado.fn_deposito_no_vivienda()
returns trigger
language plpgsql
security definer
set search_path to ''
as $function$
begin
  if new.contrato_id is not null
     and exists (select 1 from tesoreria.concepto k where k.id = new.concepto_id and k.codigo = 'deposito')
     and exists (select 1 from arriendos.contrato_inmueble ci where ci.contrato_id = new.contrato_id and ci.destino = 'vivienda') then
    raise exception 'Ley 820 de 2003, art. 16: en un arriendo de vivienda no se puede recibir depósito en dinero';
  end if;
  return new;
end $function$;

drop trigger if exists trg_deposito_no_vivienda on tesoreria.comprobante_linea;
create trigger trg_deposito_no_vivienda before insert on tesoreria.comprobante_linea
  for each row execute function privado.fn_deposito_no_vivienda();

insert into supabase_migrations.schema_migrations (version, name, statements)
values ('20261207100000', 'deposito_garantia_0017h',
        array['ver /mnt/project-files/fase2_arriendos/pantallas/sql/0017h_deposito_garantia.sql'])
on conflict (version) do nothing;

commit;
-- FIN 0017h (si ve esta línea en el editor, el archivo está completo)
