-- 0017e1 · Resolución de facturación DIAN de Inversiones Constantes (datos de Luis, 2026-12-06)
-- Autorización 18764106519549, rango 601 a 1000, sin prefijo, vigente hasta 2028-02-27.
-- Vigente desde 2026-02-27: se deduce de los 24 meses usuales; la primera factura registrada es del 2026-03-01.
-- Enlaza a la resolución las 26 facturas de IC ya registradas (números 608 a 674).
begin;

insert into facturacion.resolucion_numeracion
  (entidad_propia_id, tipo_documento, numero_resolucion, prefijo, rango_desde, rango_hasta, vigente_desde, vigente_hasta, software, observacion)
select 7, 'factura', '18764106519549', '', 601, 1000, date '2026-02-27', date '2028-02-27', 'aplicativo_dian',
       'Datos de Luis 2026-12-06. Vigente desde deducido (24 meses); confirmar con la resolución.'
 where not exists (select 1 from facturacion.resolucion_numeracion where numero_resolucion = '18764106519549');

update facturacion.documento_venta d
   set resolucion_id = r.id
  from facturacion.resolucion_numeracion r
 where r.numero_resolucion = '18764106519549'
   and d.entidad_propia_id = 7 and d.tipo = 'factura' and d.prefijo = '' and d.resolucion_id is null
   and d.numero ~ '^\d+$' and d.numero::bigint between r.rango_desde and r.rango_hasta;

insert into supabase_migrations.schema_migrations (version, name, statements)
values ('20261207080000', 'resolucion_ic_0017e1', array['ver archivo 0017e1_resolucion_ic.sql'])
on conflict (version) do nothing;

commit;
-- FIN 0017e1
