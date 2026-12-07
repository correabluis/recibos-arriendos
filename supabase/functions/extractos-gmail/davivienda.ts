// Lectura de un extracto de tarjeta de crédito Davivienda (ya sin clave). Solo extrae datos; la base guarda y valida.
// v11 (regla de oro, fase 3c): rótulos, expresiones y meses desde captura.extracto_formato (lector «davivienda_tc») y captura.mes_nombre.
import type { Formatos } from "./formato.ts";
export type MovTC = { fecha: string; descripcion: string; valor: number; moneda_origen: string | null; valor_origen: number | null;
  cuota: number; cuotas: number; valor_cuota: number; saldo_pendiente: number; transaccion: string; tasa_ea: number };
export type ExtractoTC = { ultimos4: string; desde: string; hasta: string; fecha_limite: string | null; saldo_anterior: number | null;
  compras_mes: number | null; pagos_abonos: number | null; intereses: number | null; otros_cargos: number | null; pago_total: number | null;
  pago_minimo: number | null; movimientos: MovTC[] };
const n = (s: string) => Number(s.replace(/[$,\s]/g, ""));
const L = "davivienda_tc";
export function leerDavivienda(plano: string, filas: string[], fm: Formatos): ExtractoTC {
  const f = (d: string, m: string, a: string) => { const k = fm.mes[m.toLowerCase()]; if (!k) throw new Error(`Mes desconocido «${m}»`); return `${a}-${String(k).padStart(2, "0")}-${d.padStart(2, "0")}`; };
  const t = plano.replace(/\s+/g, " ");
  const tj = t.match(fm.re(L, "tarjeta")); if (!tj) throw new Error("No se encontró el número de la tarjeta");
  const p = t.match(fm.re(L, "periodo")); if (!p) throw new Error("No se encontró el periodo de facturación");
  const v = (clave: string) => { const m = t.match(fm.re(L, clave)); return m ? n(m[1]) : null; };
  const lim = t.match(fm.re(L, "fecha_limite"));
  const ex: ExtractoTC = { ultimos4: tj[1], desde: f(p[1], p[2], p[3]), hasta: f(p[4], p[5], p[6]), fecha_limite: lim ? f(lim[1], lim[2], lim[3]) : null,
    saldo_anterior: v("saldo_anterior"), compras_mes: v("compras"), pagos_abonos: v("pagos"),
    intereses: v("intereses"), otros_cargos: v("otros_cargos"),
    pago_total: v("pago_total"), pago_minimo: v("pago_minimo"), movimientos: [] };
  // Movimientos del mes: entre «Detalle de movimientos del mes» y «Movimientos meses anteriores»
  let dentro = false, pend: { mon: string; val: number } | null = null, parcial: string | null = null;
  const re = fm.re(L, "movimiento"), inicio = fm.re(L, "inicio_movimientos", "i"), fin = fm.re(L, "fin_movimientos", "i"), moneda = fm.re(L, "moneda"),
    aparte = fm.re(L, "valores_aparte"), filaFecha = fm.re(L, "fila_fecha"), omitir = fm.re(L, "omitir", "i");
  for (const fila of filas) {
    const x = fila.replace(/\s{2,}/g, "  ").trim();
    if (inicio.test(x)) { dentro = true; continue; }
    if (fin.test(x)) { dentro = false; if (parcial) throw new Error(`Renglón ilegible: «${parcial.slice(0, 90)}»`); continue; }
    if (!dentro) continue;
    const mon = x.match(moneda);
    if (mon) { const last = ex.movimientos.at(-1); if (!parcial && last && !last.moneda_origen) { last.moneda_origen = mon[2]; last.valor_origen = n(mon[1]); } else pend = { mon: mon[2], val: n(mon[1]) }; continue; }
    let y = x.replace(/\s{2,}/g, " ");
    // Descripción larga o compra en otra moneda: la fecha y la descripción quedan en un renglón y los valores en otro
    if (parcial && aparte.test(y)) { y = `${parcial} ${y}`; parcial = null; }
    const m = y.match(re);
    if (!m) { if (filaFecha.test(y)) parcial = y; continue; }
    if (omitir.test(m[4])) continue;
    ex.movimientos.push({ fecha: f(m[1], m[2], m[3]), descripcion: m[4].trim(), valor: n(m[5]), moneda_origen: pend?.mon ?? null, valor_origen: pend?.val ?? null,
      cuota: Number(m[6]), cuotas: Number(m[7]), valor_cuota: n(m[9]), saldo_pendiente: n(m[10]), transaccion: m[12], tasa_ea: Number(m[13]) });
    pend = null;
  }
  return ex;
}
