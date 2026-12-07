// Cargue de extractos de tarjetas de crédito Davivienda desde Drive (Luis, 2026-12-04).
import * as mupdf from "npm:mupdf@1.26.4";
import { leerDavivienda } from "./davivienda.ts";
import { renglones, type Linea } from "./bancolombia.ts";
import type { Formatos } from "./formato.ts";
// deno-lint-ignore no-explicit-any
type Sql = any;
export function textos(doc: mupdf.PDFDocument): { plano: string; filas: string[] } {
  let plano = ""; const filas: string[] = [];
  for (let i = 0; i < doc.countPages(); i++) {
    const pg = doc.loadPage(i); const st = pg.toStructuredText("preserve-whitespace");
    plano += st.asText() + "\n";
    const j = JSON.parse(st.asJSON()); st.destroy(); pg.destroy();
    // deno-lint-ignore no-explicit-any
    const ls: Linea[] = j.blocks.flatMap((b: any) => (b.lines ?? []).map((l: any) => ({ x: l.x, y: l.y, text: l.text })));
    filas.push(...renglones(ls));
  }
  return { plano, filas };
}
export async function guardarTarjeta(sql: Sql, cuentaId: number, periodo: string, driveId: string, doc: mupdf.PDFDocument, fm: Formatos) {
  const { plano, filas } = textos(doc);
  const ex = leerDavivienda(plano, filas, fm);
  const [ya] = await sql`select id from tesoreria.extracto_tarjeta where cuenta_id = ${cuentaId} and periodo = ${periodo}`;
  if (ya) return { estado: "ya_cargado", movimientos: 0, ex };
  await sql.begin(async (t: Sql) => {
    const [e] = await t`insert into tesoreria.extracto_tarjeta (cuenta_id, periodo, desde, hasta, fecha_limite, ultimos4, saldo_anterior, compras_mes, pagos_abonos, intereses, otros_cargos, pago_total, pago_minimo, drive_id)
      values (${cuentaId}, ${periodo}, ${ex.desde}, ${ex.hasta}, ${ex.fecha_limite}, ${ex.ultimos4}, ${ex.saldo_anterior}, ${ex.compras_mes}, ${ex.pagos_abonos}, ${ex.intereses}, ${ex.otros_cargos}, ${ex.pago_total}, ${ex.pago_minimo}, ${driveId}) returning id`;
    let i = 0;
    for (const m of ex.movimientos) {
      i++;
      await t`insert into tesoreria.extracto_tarjeta_movimiento (extracto_tarjeta_id, orden, fecha, descripcion, valor, moneda_origen, valor_origen, cuota, cuotas, valor_cuota, saldo_pendiente, transaccion, tasa_ea)
        values (${e.id}, ${i}, ${m.fecha}, ${m.descripcion}, ${m.valor}, ${m.moneda_origen}, ${m.valor_origen}, ${m.cuota}, ${m.cuotas}, ${m.valor_cuota}, ${m.saldo_pendiente}, ${m.transaccion}, ${m.tasa_ea})`;
    }
  });
  return { estado: "cargado", movimientos: ex.movimientos.length, ex };
}
